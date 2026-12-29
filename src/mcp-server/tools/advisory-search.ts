/**
 * @fileoverview Search ATCSCC indexes first, then check only unresolved reroute cancellations.
 * @module mcp-server/tools/advisory-search
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, timeout } from '@cyanheads/mcp-ts-core/errors';
import type { AdvisoryCategory } from '@/services/advisory/advisory-ref.js';
import { type AdvisoryIndexRow, getAdvisoryService } from '@/services/advisory/advisory-service.js';

const SEARCH_BUDGET_MS = 45_000;
const SERVICE_GAPS = {
  advisory_service_unavailable: 'FAA service unavailable',
  advisory_contract_changed: 'FAA layout or path changed',
  upstream_rate_limited: 'FAA rate limit',
  retry_deadline_exceeded: 'deadline exceeded',
  pacer_shed: 'local pacing',
};
type ServiceGap = keyof typeof SERVICE_GAPS;
type Gap = ServiceGap | 'busy' | 'missing' | 'unrecognized';

function isServiceGap(value: unknown): value is ServiceGap {
  return typeof value === 'string' && Object.hasOwn(SERVICE_GAPS, value);
}

/** Fold both operands for literal matching without changing the query echo or FAA text. */
export function foldQuery(text: string): string {
  // Discard standalone marks before NFD can spend time reordering them.
  return text
    .replace(/\p{M}+/gu, '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Only the opening statement is searchable. Remarks can name unrelated routes. */
function cancellationLine(text: string): string | undefined {
  const [first] = text.trimStart().split(/[\r\n\u2028\u2029]/, 1);
  if (!first) return;
  const line = foldQuery(first);
  const suffix = ' has been cancelled.';
  if (!line.endsWith(suffix)) return;
  const name = line.slice(0, -suffix.length);
  // A leading field label is not a reroute name. FCA prefixes are part of the name.
  if (name.includes(':') && (!name.startsWith('fca') || name.endsWith(':'))) return;
  return line;
}

/** Whether a control element is `code` whole, or holds it as a `/`- or space-separated part. */
function hasControlElement(controlElement: string | undefined, code: string): boolean {
  if (!controlElement) return false;
  const element = controlElement.toUpperCase();
  return element === code || element.split(/[\s/]+/).includes(code);
}

/** Keep key order independent of completion order. Only index reads can use both slots. */
async function readBatch<Key, Value>(
  keys: Key[],
  signal: AbortSignal,
  concurrency: 1 | 2,
  read: (key: Key) => Promise<Value>,
) {
  const pending = keys.values();
  const values = new Map<Key, Value>();
  const gaps = new Map<Key, ServiceGap>();
  let retryAtMs: number | undefined;
  let failure: McpError | undefined;
  async function worker() {
    for (const key of pending) {
      if (signal.aborted) return;
      try {
        values.set(key, await read(key));
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof McpError)) throw error;
        const reason = error.data?.reason;
        if (!isServiceGap(reason)) throw error;
        gaps.set(key, reason);
        const wait = error.data?.retryAfter;
        if (
          reason !== 'advisory_contract_changed' &&
          typeof wait === 'number' &&
          Number.isFinite(wait) &&
          wait >= 0
        ) {
          retryAtMs = Math.max(retryAtMs ?? 0, Date.now() + wait * 1000);
        }
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { values, failure, gaps, retryAtMs };
}

/** Search newest-first dates under one caller-local deadline. Shared loads keep their own timers. */
export async function searchAdvisories(
  dates: string[],
  categories: AdvisoryCategory[] | undefined,
  element: string | undefined,
  queryText: string | undefined,
  ctx: Context,
) {
  const service = getAdvisoryService();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SEARCH_BUDGET_MS);
  const signal = AbortSignal.any([ctx.signal, deadline.signal]);
  const caller = { ...ctx, signal };
  try {
    const indexes = await readBatch(dates, signal, 2, (date) =>
      service.listAdvisories(date, categories, caller),
    );
    ctx.signal.throwIfAborted();
    if (!indexes.values.size) {
      throw (
        indexes.failure ??
        timeout('The FAA advisory indexes did not arrive before the search deadline.', {
          reason: 'retry_deadline_exceeded',
        })
      );
    }
    const daysRead: string[] = [];
    const daysUnavailable: string[] = [];
    const query = queryText ? foldQuery(queryText) : '';
    const matches = (text: string) => foldQuery(text).includes(query);
    const rows: AdvisoryIndexRow[] = [];
    const hits = new Set<AdvisoryIndexRow>();
    const unresolved: AdvisoryIndexRow[] = [];
    let skippedRows = 0;
    for (const date of dates) {
      const index = indexes.values.get(date);
      if (!index) {
        daysUnavailable.push(date);
        continue;
      }
      daysRead.push(date);
      skippedRows += index.skippedRows;
      for (const row of index.rows) {
        rows.push(row);
        if (element && !hasControlElement(row.controlElement, element)) continue;
        if (
          !query ||
          (row.controlElement && matches(row.controlElement)) ||
          (row.subject && matches(row.subject)) ||
          row.details?.some(matches)
        ) {
          hits.add(row);
        } else if (row.subject?.toUpperCase() === 'REROUTE CANCELLATION') {
          unresolved.push(row);
        }
      }
    }
    const cancellations = await readBatch(unresolved, signal, 1, async (row) => {
      const page = await service.getCancellation(row, caller, row === unresolved[0]);
      if (!page) return 'busy' as const;
      if (!page.found) return 'missing' as const;
      return cancellationLine(page.text ?? '')?.includes(query) ?? ('unrecognized' as const);
    });
    ctx.signal.throwIfAborted();
    const unchecked: Gap[] = [];
    for (const row of unresolved) {
      const matched = cancellations.values.get(row);
      if (matched === true) hits.add(row);
      else if (matched !== false)
        unchecked.push(matched ?? cancellations.gaps.get(row) ?? 'retry_deadline_exceeded');
    }
    return {
      daysRead,
      daysUnavailable,
      rowCount: rows.length,
      matching: rows.filter((row) => hits.has(row)),
      skippedRows,
      ...coverageNotice(
        daysUnavailable,
        indexes.gaps,
        unchecked,
        indexes.retryAtMs,
        cancellations.retryAtMs,
      ),
    };
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

/** The search deadline leaves unfinished keys with neither a value nor a service error. */
function coverageNotice(
  days: string[],
  indexGaps: Map<string, ServiceGap>,
  unchecked: Gap[],
  indexRetryMs?: number,
  pageRetryMs?: number,
) {
  if (!days.length && !unchecked.length) return {};
  const byDate = Map.groupBy(days, (date) => indexGaps.get(date) ?? 'retry_deadline_exceeded');
  const byPage = Map.groupBy(unchecked, (cause) => cause);
  const parts = ['Partial coverage.'];
  for (const [cause, dates] of byDate)
    parts.push(`Unavailable indexes — ${SERVICE_GAPS[cause]} (${dates.join(', ')}).`);
  if (unchecked.length) {
    const counts = [...byPage].map(([cause, { length: n }]) => {
      const plural = n === 1 ? '' : 's';
      switch (cause) {
        case 'busy':
          return `${n} busy check${plural}`;
        case 'missing':
          return `${n} missing page${plural}`;
        case 'unrecognized':
          return `${n} unrecognized opening line${plural}`;
        default:
          return `${n} — ${SERVICE_GAPS[cause]}`;
      }
    });
    parts.push(
      `Could not verify ${unchecked.length} reroute cancellation${unchecked.length === 1 ? '' : 's'} (${counts.join(', ')}).`,
    );
  }
  const transient = [...byDate.keys(), ...byPage.keys()].some(
    (cause) => !['advisory_contract_changed', 'missing', 'unrecognized'].includes(cause),
  );
  const retryAtMs = Math.max(indexRetryMs ?? 0, pageRetryMs ?? 0);
  const retryAfter =
    indexRetryMs === undefined && pageRetryMs === undefined
      ? undefined
      : Math.max(0, Math.ceil((retryAtMs - Date.now()) / 1000));
  if (transient) {
    const when = retryAfter === undefined ? ' in about a minute' : '';
    parts.push(`Retry${when} with the same filters and offset 0.`);
  } else {
    parts.push('Restart at offset 0 if coverage changes.');
  }
  return { coverage: parts.join(' '), retryAfter };
}
