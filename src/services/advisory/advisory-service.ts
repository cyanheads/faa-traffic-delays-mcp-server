/**
 * @fileoverview ATCSCC advisories database client (`https://www.fly.faa.gov/adv/`): fetches one
 * advisory page by number and UTC date, or the index of the advisories issued on a UTC date,
 * through the paced, retried fetch boundary. An advisory page yields its title, text block,
 * effective period (as printed, and as ISO 8601 start and end), and signature time; an index page
 * yields one row per advisory. Issued advisories and nonempty indexes for a UTC date over for an
 * hour are cached for 6 h. Misses, empty indexes, and open dates' indexes are cached for 60 s. At
 * most 200 pages and 50 indexes are cached, each as a copy of its parsed values that shares no
 * memory with the page it was read from.
 * @module services/advisory/advisory-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serializationError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { RequestContext } from '@cyanheads/mcp-ts-core/utils';
import {
  FaaHttpClient,
  type HttpServiceOptions,
  MAX_QUEUE_WAIT_MS,
  type UpstreamProfile,
} from '@/services/upstream/faa-http-client.js';
import { TtlCache } from '@/services/upstream/ttl-cache.js';
import {
  type AdvisoryCategory,
  buildAdvisoryIndexUrl,
  buildAdvisoryUrl,
  parseAdvisoryLink,
} from './advisory-ref.js';

/** Lifetime of an issued advisory or a nonempty index for a settled date. */
const FINAL_TTL_MS = 6 * 60 * 60 * 1000;
/** Lifetime of a miss, empty index, or index for a date still open. */
const SHORT_TTL_MS = 60_000;
const MAX_CACHED_PAGES = 200;
const MAX_CACHED_INDEXES = 50;
/** How long after a UTC day ends before that date takes no new advisory, allowing for late entry. */
const DATE_SETTLES_AFTER_MS = 60 * 60 * 1000;

const utcDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const START_LIMIT = { perMs: 60_000, requests: 20 };
// Reserve starts when independent callers consume a queue wait's worth of the host rate.
const PRIMARY_THRESHOLD = Math.floor(
  (MAX_QUEUE_WAIT_MS * START_LIMIT.requests) / START_LIMIT.perMs,
);

const PROFILE: UpstreamProfile = {
  accept: 'text/html',
  contractChangedReason: 'advisory_contract_changed',
  htmlIsMaintenance: false,
  maxBodyBytes: 2 * 1024 * 1024,
  pacer: {
    cooldown: { baseMs: 5_000, maxMs: 60_000 },
    limits: [START_LIMIT],
    maxConcurrent: 2,
    minStartGapMs: 500,
    name: 'FAA advisories database',
  },
  service: 'The FAA advisories database',
  unavailableReason: 'advisory_service_unavailable',
};

/** What an advisory page yields. `found: false` is the database's own "NO Advisory." page. */
export interface AdvisoryPage {
  controlElement?: string;
  /** End of the advisory notice's effective period, ISO 8601 UTC. */
  effectiveEnd?: string;
  /** Start of the advisory notice's effective period, ISO 8601 UTC. */
  effectiveStart?: string;
  /** The advisory notice's effective period as printed, `DDHHMM-DDHHMM` (UTC). */
  effectiveTime?: string;
  found: boolean;
  /** Signature time, ISO 8601 UTC. */
  sentAt?: string;
  subject?: string;
  text?: string;
  title?: string;
}

/** One row of the advisory index. */
export interface AdvisoryIndexRow {
  controlElement?: string;
  /** Advisory UTC date, `YYYY-MM-DD`, from the row's link. */
  date: string;
  /** Brief-title lines after the first (a reroute or FCA name, constrained area, valid period). */
  details?: string[];
  number: number;
  /** Later distinct sends in ascending order, ISO 8601 UTC. */
  resentAt?: string[];
  /** Earliest known index send time, ISO 8601 UTC. */
  sentAt?: string;
  subject?: string;
}

/** The advisories issued on one UTC date, newest first, and the rows that could not be read. */
export interface AdvisoryIndex {
  rows: AdvisoryIndexRow[];
  skippedRows: number;
}

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['nbsp', ' '],
  ['quot', '"'],
]);

/** Code points a numeric entity stays encoded for: controls except TAB, LF, CR; bidi controls. */
const isUndecoded = (code: number): boolean =>
  (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
  (code >= 0x7f && code <= 0x9f) ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069);

/**
 * Decodes the HTML entities the advisory pages use (named, decimal, and hex). A numeric entity for
 * a control or bidi character stays encoded, so the decoded text carries none it did not already.
 */
export function decodeEntities(value: string): string {
  return value.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const code = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isInteger(code) || code > 0x10ffff || isUndecoded(code)) return match;
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES.get(entity.toLowerCase()) ?? match;
  });
}

const cellText = (html: string): string =>
  decodeEntities(html.replace(/<[^<>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The content of the first element whose opening tag matches `open`, up to the next `</tag>`, and
 * the offset just past that closing tag. Each tag is found by its own search, so the work stays
 * linear in the page; one lazy `open([\s\S]*?)close` pattern rescans the rest of the page from
 * every opening tag that has no closing tag.
 */
function element(
  html: string,
  open: RegExp,
  tag: string,
): { content: string; end: number } | undefined {
  const opening = open.exec(html);
  if (!opening) return;
  const start = opening.index + opening[0].length;
  const closing = new RegExp(`</${tag}>`, 'gi');
  closing.lastIndex = start;
  const close = closing.exec(html);
  if (!close) return;
  return { content: html.slice(start, close.index), end: closing.lastIndex };
}

/**
 * The markup after each opening tag `open` matches, up to the next one or the end of `html`. A
 * table row or cell ends where the next begins, as HTML lets it omit its end tag, so an end tag
 * left out or written with spaces (`</TD >`) never merges two rows or two cells into one.
 */
const sections = (html: string, open: RegExp): string[] => html.split(open).slice(1);

const HEADER_CELL = /<TH\s+class=["']?header["']?[^<>]*>/i;
const PRE_BLOCK = /<PRE[^<>]*>/i;
const VALUE_CELL = /<TD\s+class=["']?val["']?[^<>]*>/i;

/** The `TD class=val` cell that follows a `LABEL:` cell, as plain text. */
function labelledValue(html: string, label: string): string | undefined {
  const at = html.search(new RegExp(`${label}:`, 'i'));
  const value = at < 0 ? undefined : element(html.slice(at), VALUE_CELL, 'TD')?.content;
  const text = value === undefined ? undefined : cellText(value);
  return text || undefined;
}

/**
 * `ATCSCC ADVZY <n> <control element> <date> <subject>`, the title form of advisory pages
 * (`MM/DD/YYYY`) and of the index's brief titles (`MM/DD/YY`). The control element runs to the
 * first date, so it can hold spaces (`EWR AND SATS/ZNY`).
 */
const TITLE_PATTERN = /^ATCSCC ADVZY \d+ (.+?) \d{2}\/\d{2}\/\d{2}(?:\d{2})? (.+)$/s;

/** Control element and subject of an `ATCSCC ADVZY …` title; undefined for a title in another form. */
function splitTitle(title: string): { controlElement: string; subject: string } | undefined {
  const [, controlElement, subject] = TITLE_PATTERN.exec(title) ?? [];
  return controlElement && subject ? { controlElement, subject } : undefined;
}

const EFFECTIVE_LINE = /^\d{6}-\d{6}$/;
const SIGNATURE_LINE = /^\d{2}\/\d{2}\/\d{2} \d{2}:\d{2}(?=\s|$)/;
/** The index's SEND TIME, `MM/DD/YY HH:MM`. */
const INDEX_SEND_TIME =
  /^(?<month>\d{2})\/(?<day>\d{2})\/(?<yy>\d{2}) (?<hour>\d{2}):(?<minute>\d{2})$/;
/** A page's SIGNATURE, `YY/MM/DD HH:MM`. */
const SIGNATURE_TIME =
  /^(?<yy>\d{2})\/(?<month>\d{2})\/(?<day>\d{2}) (?<hour>\d{2}):(?<minute>\d{2})$/;

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');

/** `YYYY-MM-DDTHH:MM:00Z`; undefined unless the fields name a real UTC minute. */
function utcMinute(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): string | undefined {
  const iso = `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso.replace('Z', '.000Z')
    ? iso
    : undefined;
}

/** The month `months` after `year`-`month` (both 1-based), as `[year, month]`. */
function addMonths(year: number, month: number, months: number): [number, number] {
  const index = year * 12 + month - 1 + months;
  return [Math.floor(index / 12), (index % 12) + 1];
}

/**
 * A printed send time (UTC) as ISO 8601, in the century that puts it nearest the advisory's own
 * date; undefined unless it names a real minute. `pattern` names the field order: the index's
 * `INDEX_SEND_TIME` or a page's `SIGNATURE_TIME`.
 */
function sendTime(value: string, pattern: RegExp, advisoryDate: string): string | undefined {
  const fields = pattern.exec(value)?.groups;
  if (!fields) return;
  const advisoryYear = Number(advisoryDate.slice(0, 4));
  const year = advisoryYear + ((Number(fields.yy) - (advisoryYear % 100) + 150) % 100) - 50;
  return utcMinute(
    year,
    Number(fields.month),
    Number(fields.day),
    Number(fields.hour),
    Number(fields.minute),
  );
}

/**
 * Resolve an FAA day and clock against a UTC date, preferring the anchor month on a tie.
 * Plan items, event windows and advisory notices all omit the month and year.
 */
export function nearestUtcMinute(
  anchorDate: string,
  day: number,
  hour: number,
  minute: number,
): string | undefined {
  const anchorMs = Date.parse(anchorDate);
  const daysAway = (iso: string): number => Math.abs(Date.parse(iso.slice(0, 10)) - anchorMs);
  const year = Number(anchorDate.slice(0, 4));
  const month = Number(anchorDate.slice(5, 7));
  let nearest: string | undefined;
  for (const offset of [0, -1, 1]) {
    const candidate = utcMinute(...addMonths(year, month, offset), day, hour, minute);
    if (candidate && (!nearest || daysAway(candidate) < daysAway(nearest))) nearest = candidate;
  }
  return nearest;
}

/**
 * The ISO 8601 start and end of a printed `DDHHMM-DDHHMM` effective period, which names days of
 * month only. The start is the date with its day nearest the advisory's UTC date, in the month
 * before, the same month, or the month after (the same month on a tie), so a re-sent reroute keeps
 * the window it opened the day before, across a month end too. The end is the first date at or
 * after the start with its day, in the start's month or the next: the form names no month, so a
 * later one would be a guess. Neither is returned unless both name a real minute.
 */
function effectivePeriod(
  effectiveTime: string,
  advisoryDate: string,
): { effectiveEnd: string; effectiveStart: string } | undefined {
  if (!EFFECTIVE_LINE.test(effectiveTime)) return;
  // Fixed-width fields: start day, hour, minute at 0, 2, 4; end day, hour, minute at 7, 9, 11.
  const field = (at: number): number => Number(effectiveTime.slice(at, at + 2));
  const effectiveStart = nearestUtcMinute(advisoryDate, field(0), field(2), field(4));
  if (!effectiveStart) return;
  const startYear = Number(effectiveStart.slice(0, 4));
  const startMonth = Number(effectiveStart.slice(5, 7));
  for (const offset of [0, 1]) {
    const [endYear, endMonth] = addMonths(startYear, startMonth, offset);
    const effectiveEnd = utcMinute(endYear, endMonth, field(7), field(9), field(11));
    if (effectiveEnd && effectiveEnd >= effectiveStart) return { effectiveEnd, effectiveStart };
  }
  return;
}

/**
 * The effective time and signature a raw-text advisory (an operations plan, a required reroute)
 * prints as the last non-blank lines of its text, `012131-012359` then
 * `26/10/01 21:31  DCCOPS.lxstn35`, in the shape the labelled cells carry: whichever of the last
 * two lines is exactly `DDHHMM-DDHHMM`, and the last line's `YY/MM/DD HH:MM` prefix.
 */
function trailingTimes(text: string): {
  effectiveTime: string | undefined;
  signature: string | undefined;
} {
  const lines = text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines.at(-1) ?? '';
  const effectiveTime = [lines.at(-2) ?? '', last].find((line) => EFFECTIVE_LINE.test(line));
  const signature = SIGNATURE_LINE.exec(last)?.[0];
  return { effectiveTime, signature };
}

/**
 * Reads one advisory page of the UTC date `date` (`YYYY-MM-DD`). No title and no text block with
 * the database's "NO Advisory." marker is a miss; a title without a text block means the layout
 * changed; a page with none of the three is not an advisory page at all (an error or maintenance
 * page) and reads as unavailable. The effective time and signature come from their labelled cells,
 * or, for a field whose cell the page lacks, from the last lines of the text. The effective time is
 * kept as printed beside its ISO 8601 start and end, and the signature becomes ISO 8601; `date`
 * anchors both.
 */
export function parseAdvisoryPage(html: string, url: string, date: string): AdvisoryPage {
  const titleCell = element(html, HEADER_CELL, 'TH')?.content;
  const title = titleCell === undefined ? undefined : cellText(titleCell) || undefined;
  const pre = element(html, PRE_BLOCK, 'PRE');
  if (!pre) {
    if (title) {
      throw serializationError(
        'The FAA advisory page has a title but no advisory text block, so its layout has changed.',
        { reason: 'advisory_contract_changed', retryable: false, url },
      );
    }
    if (/NO\s+Advisory\./i.test(html)) return { found: false };
    throw serviceUnavailable(
      'The FAA advisories database returned a page that is neither an advisory nor its "NO Advisory." notice, likely an error or maintenance page.',
      { reason: 'advisory_service_unavailable', url },
    );
  }
  const text = decodeEntities(pre.content).trim();
  if (/^no\s+message\.?$/i.test(text)) {
    throw serviceUnavailable(
      'The FAA advisories database returned a placeholder instead of the advisory text.',
      { reason: 'advisory_service_unavailable', url },
    );
  }
  const afterText = html.slice(pre.end);
  const titleParts = title ? splitTitle(title) : undefined;
  let effectiveTime = labelledValue(afterText, 'EFFECTIVE TIME');
  let signature = labelledValue(afterText, 'SIGNATURE');
  if (!effectiveTime || !signature) {
    const trailing = trailingTimes(text);
    effectiveTime ??= trailing.effectiveTime;
    signature ??= trailing.signature;
  }
  const sentAt = signature && sendTime(signature, SIGNATURE_TIME, date);
  return {
    found: true,
    ...(title && { title }),
    ...titleParts,
    ...(effectiveTime && { effectiveTime, ...effectivePeriod(effectiveTime, date) }),
    ...(sentAt && { sentAt }),
    ...(text && { text }),
  };
}

const CAPTION_CELL = /<TH\s+class=["']?caption["']?[^<>]*>/i;
const ROW = /<TR\b[^<>]*>/i;
const CELL = /<TD\b[^<>]*>/i;
const LINE_BREAK = /<BR\s*\/?>/i;
const HREF = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/i;
const NO_MATCH = /NO\s+ADVISORIES\s+MATCH\s+YOUR\s+SELECTION/i;

/**
 * One index row from its cells: NUMBER (whose link's href carries the advisory number and date),
 * CONTROL ELEMENT, DATE (the date typed in the title, not read), BRIEF TITLE, SEND TIME. A row
 * whose href lacks an advisory number in 1–999 or a real calendar date is unreadable; the link text
 * and other attributes are never read for either.
 */
function indexRow([numberCell = '', elementCell = '', , titleCell = '', sendCell = '']: string[]):
  | AdvisoryIndexRow
  | undefined {
  const [, doubleQuoted, singleQuoted, bare] = HREF.exec(numberCell) ?? [];
  const href = doubleQuoted ?? singleQuoted ?? bare;
  const ref = parseAdvisoryLink(href && decodeEntities(href));
  if (!ref) return;
  const controlElement = cellText(elementCell);
  const [first, ...details] = titleCell.split(LINE_BREAK).map(cellText).filter(Boolean);
  const subject = first && (splitTitle(first)?.subject ?? first);
  const sentAt = sendTime(cellText(sendCell), INDEX_SEND_TIME, ref.date);
  return {
    number: ref.number,
    date: ref.date,
    ...(controlElement && { controlElement }),
    ...(subject && { subject }),
    ...(details.length > 0 && { details }),
    ...(sentAt && { sentAt }),
  };
}

/**
 * Reads an advisory index page: every row of the result table that opens at the first caption
 * (one caption for the whole date, or one per category table), newest first. A row without an
 * advisory link is skipped and counted. No caption means the page is not an index at all (an error
 * or maintenance page) and reads as unavailable. A caption with neither an advisory row nor the
 * no-match notice under it, or rows none of which is readable, means the layout changed.
 */
export function parseAdvisoryIndex(html: string, url: string): AdvisoryIndex {
  const caption = CAPTION_CELL.exec(html);
  if (!caption) {
    throw serviceUnavailable(
      'The FAA advisories database returned a page that is neither an advisory index nor its no-match notice, likely an error or maintenance page.',
      { reason: 'advisory_service_unavailable', url },
    );
  }
  const tableEnd = /<\/TABLE>/gi;
  tableEnd.lastIndex = caption.index;
  const table = html.slice(caption.index, tableEnd.exec(html)?.index ?? html.length);
  const rows: AdvisoryIndexRow[] = [];
  let skippedRows = 0;
  let emptyCaptions = 0;
  for (const captioned of sections(table, CAPTION_CELL)) {
    let advisoryRows = 0;
    for (const row of sections(captioned, ROW)) {
      const cells = sections(row, CELL);
      // Caption, column-header, and no-match rows hold TH cells only.
      if (cells.length === 0) continue;
      advisoryRows++;
      const parsed = indexRow(cells);
      if (parsed) rows.push(parsed);
      else skippedRows++;
    }
    if (advisoryRows === 0 && !NO_MATCH.test(captioned)) emptyCaptions++;
  }
  if (emptyCaptions > 0 || (rows.length === 0 && skippedRows > 0)) {
    throw serializationError(
      'The FAA advisory index has its caption but no readable advisory row, so its layout has changed.',
      { reason: 'advisory_contract_changed', retryable: false, url },
    );
  }
  // A number can carry distinct titles. Encode field and line boundaries even in FAA punctuation.
  const groups = Map.groupBy(rows, ({ date, number, controlElement, subject, details }) =>
    JSON.stringify([date, number, controlElement, subject, details]),
  );
  const advisories: AdvisoryIndexRow[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;
    if (group.length > 1) {
      const times = new Set(group.flatMap((row) => (row.sentAt ? [row.sentAt] : [])));
      const [sentAt, ...resentAt] = [...times].sort();
      if (sentAt) first.sentAt = sentAt;
      if (resentAt.length) first.resentAt = resentAt;
    }
    advisories.push(first);
  }
  advisories.sort((a, b) => b.number - a.number);
  return { rows: advisories, skippedRows };
}

/** Client for ATCSCC advisory pages and the per-date advisory index. */
export class AdvisoryService implements Disposable {
  private readonly client: FaaHttpClient;
  private readonly indexes: TtlCache;
  private readonly now: () => number;
  private readonly pages: TtlCache;
  private readonly primaryCallers = new WeakSet<Context>();
  private readonly primaryStarts: number[] = [];
  private checkingCancellation = false;

  constructor(options: HttpServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.pages = new TtlCache(this.now, MAX_CACHED_PAGES);
    this.indexes = new TtlCache(this.now, MAX_CACHED_INDEXES);
    this.client = new FaaHttpClient(PROFILE, options);
  }

  /** One advisory by number and UTC date (`YYYY-MM-DD`). */
  getAdvisory(advisoryNumber: number, date: string, ctx: Context): Promise<AdvisoryPage> {
    return this.readPage(advisoryNumber, date, ctx, 'primary');
  }

  /**
   * One cold cancellation load at a time leaves the other slot for indexes and direct reads.
   * Give a burst of primary traffic one chance to clear before yielding the remaining starts.
   * A skipped check is unknown, never a negative match.
   */
  async getCancellation(
    row: AdvisoryIndexRow,
    ctx: Context,
    first: boolean,
  ): Promise<AdvisoryPage | undefined> {
    const key = `${row.date}/${row.number}`;
    const waitMs = this.primaryWaitMs();
    if (first && waitMs && !this.checkingCancellation) {
      const existing = this.pages.getExisting<AdvisoryPage>(key, ctx.signal);
      if (existing) return existing;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(finish, waitMs);
        function finish() {
          clearTimeout(timer);
          ctx.signal.removeEventListener('abort', finish);
          resolve();
        }
        ctx.signal.addEventListener('abort', finish, { once: true });
      });
      ctx.signal.throwIfAborted();
    }
    if (this.checkingCancellation || this.primaryWaitMs() !== 0) {
      return this.pages.getExisting<AdvisoryPage>(key, ctx.signal);
    }
    return this.readPage(row.number, row.date, ctx, 'cancellation');
  }

  private readPage(
    advisoryNumber: number,
    date: string,
    ctx: Context,
    purpose: 'primary' | 'cancellation',
  ): Promise<AdvisoryPage> {
    const url = buildAdvisoryUrl(advisoryNumber, date);
    return this.pages.get(
      `${date}/${advisoryNumber}`,
      async () => {
        if (purpose === 'primary') this.recordPrimary(ctx);
        else this.checkingCancellation = true;
        const page = await this.client
          .request({
            context: this.logContext('AdvisoryService.getAdvisory', ctx),
            errorData: { url },
            operation: PROFILE.service,
            parse: (html) => parseAdvisoryPage(html, url, date),
            url,
          })
          .finally(() => {
            // A caller may leave before the shared load settles.
            if (purpose === 'cancellation') this.checkingCancellation = false;
          });
        const ttlMs = page.found ? FINAL_TTL_MS : SHORT_TTL_MS;
        return { ttlMs, value: structuredClone(page) };
      },
      ctx.signal,
    );
  }

  /**
   * The ATCSCC advisories issued on one UTC date (`YYYY-MM-DD`), newest first. `categories`
   * narrows the read to those category tables, and an empty list reads every advisory, as none
   * does; each date and category set is its own cache entry.
   */
  listAdvisories(
    date: string,
    categories: readonly AdvisoryCategory[] | undefined,
    ctx: Context,
  ): Promise<AdvisoryIndex> {
    const url = buildAdvisoryIndexUrl(date, categories);
    return this.indexes.get(
      url,
      async () => {
        this.recordPrimary(ctx);
        const index = await this.client.request({
          context: this.logContext('AdvisoryService.listAdvisories', ctx),
          errorData: { url },
          operation: PROFILE.service,
          parse: (html) => parseAdvisoryIndex(html, url),
          url,
        });
        const ttlMs = index.rows.length > 0 && this.isSettled(date) ? FINAL_TTL_MS : SHORT_TTL_MS;
        return { ttlMs, value: structuredClone(index) };
      },
      ctx.signal,
    );
  }

  dispose(): void {
    this.client.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** Count cold callers, not individual dates of one range. Use the pacer's clock. */
  private recordPrimary(ctx: Context): void {
    if (this.primaryCallers.has(ctx)) return;
    this.primaryCallers.add(ctx);
    this.primaryStarts.push(Date.now());
    if (this.primaryStarts.length > PRIMARY_THRESHOLD + 1) this.primaryStarts.shift();
  }

  /** Below the host rate, start now. At capacity, allow one wait. Above it, yield outright. */
  private primaryWaitMs(): number | undefined {
    const cutoff = Date.now() - MAX_QUEUE_WAIT_MS;
    const recent = this.primaryStarts.filter((start) => start > cutoff);
    if (recent.length > PRIMARY_THRESHOLD) return undefined;
    const oldest = recent[0];
    return oldest !== undefined && recent.length === PRIMARY_THRESHOLD ? oldest - cutoff : 0;
  }

  /** Whether the UTC day `date` ended over an hour ago, so no advisory can join it. */
  private isSettled(date: string): boolean {
    return date < utcDate(this.now() - DATE_SETTLES_AFTER_MS);
  }

  /** Log context of the caller that starts a shared load. */
  private logContext(operation: string, ctx: Context): RequestContext {
    return {
      operation,
      requestId: ctx.requestId,
      timestamp: new Date(this.now()).toISOString(),
      ...(ctx.traceId && { traceId: ctx.traceId }),
    };
  }
}

// --- Init/accessor ---

let service: AdvisoryService | undefined;

/** Constructs the singleton; called from `createApp({ setup })`. */
export function initAdvisoryService(options: HttpServiceOptions = {}): AdvisoryService {
  service = new AdvisoryService(options);
  return service;
}

/** The singleton; throws when `initAdvisoryService()` has not run. */
export function getAdvisoryService(): AdvisoryService {
  if (!service) {
    throw new Error('AdvisoryService not initialized — call initAdvisoryService() in setup()');
  }
  return service;
}
