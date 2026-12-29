/**
 * @fileoverview Tolerant parsers for the NAS Status feeds. Bodies are `unknown` and read field by
 * field: a wrong top-level shape is `feed_contract_changed`, a row without its key is skipped and
 * counted, a known field with an unexpected type is omitted and reported as drift (never coerced),
 * and an unknown row key is reported and otherwise ignored.
 * @module services/nas-status/feed-parsers
 */

import { serializationError } from '@cyanheads/mcp-ts-core/errors';
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import { parseAdvisoryLink } from '@/services/advisory/advisory-ref.js';
import { nearestUtcMinute } from '@/services/advisory/advisory-service.js';
import { resolveAirportCode } from '@/services/airport-directory/airport-directory.js';
import type {
  AirportEvents,
  AirspaceFlowProgram,
  Closure,
  ConstrainedAreaType,
  DailyWindow,
  DelayBand,
  DelayProfile,
  FeedRows,
  GroundDelayProgram,
  GroundStop,
  Likelihood,
  OperationsPlan,
  PacingAirport,
  PlannedItem,
  ProbabilityOfExtension,
  RunwayConfiguration,
  TerminalPlannedItem,
  TimeQualifier,
  Trend,
} from './types.js';

/** Receives drift signals; the service logs each distinct one once per process. */
export interface ParseReporter {
  /** A known field arrived with an unexpected type and was omitted. `path` has no row indices. */
  drift(path: string, observedType: string): void;
  /** A row carried a key this server does not read. */
  unknownKey(feed: string, key: string): void;
}

/** A NAS Status feed, by its `/api/` path segment. */
export type Feed =
  | 'airport-events'
  | 'enroute-events'
  | 'operations-plan'
  | 'miscellaneous-info'
  | 'pacing-airports';

/** How caller-facing messages name each feed: `The FAA NAS Status ${label} feed`. */
const FEED_LABELS: Record<Feed, string> = {
  'airport-events': 'airport events',
  'enroute-events': 'en-route events',
  'miscellaneous-info': 'announcements',
  'operations-plan': 'operations plan',
  'pacing-airports': 'pacing airports',
};

/** `The FAA NAS Status operations plan feed`: the feed as caller-facing messages name it. */
export const feedName = (feed: Feed): string => `The FAA NAS Status ${FEED_LABELS[feed]} feed`;

type Obj = Record<string, unknown>;

const describeType = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

/** `value` when it is a finite number; anything else, Infinity and NaN included, reads as absent. */
const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** The error every unrecognizable feed body raises. */
function feedContractChanged(feed: Feed, detail: string): Error {
  return serializationError(
    `${feedName(feed)} returned a shape this server does not recognize (${detail}).`,
    { feed, reason: 'feed_contract_changed', retryable: false },
  );
}

/** Typed field access over one upstream object, reporting wrong-typed fields as drift. */
class Fields {
  constructor(
    private readonly obj: Obj,
    private readonly path: string,
    private readonly report: ParseReporter,
    private readonly unreadableSections: Set<string>,
  ) {}

  private read(key: string): unknown {
    const value = this.obj[key];
    return value === null ? undefined : value;
  }

  /** Reports `key` as drifted to the observed type of `value`; always returns `undefined`. */
  flag(key: string, value: unknown): undefined {
    this.report.drift(`${this.path}.${key}`, describeType(value));
    return;
  }

  /** Records a lost structured section independently of process-wide drift logging. */
  unreadable(key: string): void {
    this.unreadableSections.add(`${this.path}.${key}`);
  }

  /** A non-blank string, verbatim. Blank strings read as absent. */
  string(key: string): string | undefined {
    const value = this.read(key);
    if (value === undefined) return;
    if (typeof value !== 'string') return this.flag(key, value);
    return value.trim() ? value : undefined;
  }

  number(key: string): number | undefined {
    const value = this.read(key);
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value)) return this.flag(key, value);
    return value;
  }

  boolean(key: string): boolean | undefined {
    const value = this.read(key);
    if (value === undefined) return;
    if (typeof value !== 'boolean') return this.flag(key, value);
    return value;
  }

  /** A coordinate the feed sends as a numeric string (a number is accepted too). */
  coordinate(key: string): number | undefined {
    const value = this.read(key);
    if (value === undefined) return;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string') return this.flag(key, value);
    const parsed = Number(value.trim());
    return value.trim() && Number.isFinite(parsed) ? parsed : undefined;
  }

  /**
   * A string array; non-string items are dropped and reported as drift, blank strings dropped
   * silently. Empty arrays read as absent.
   */
  stringList(key: string): string[] | undefined {
    const value = this.read(key);
    if (value === undefined) return;
    if (!Array.isArray(value)) return this.flag(key, value);
    const items: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') this.flag(`${key}[]`, item);
      else if (item.trim()) items.push(item);
    }
    return items.length > 0 ? items : undefined;
  }

  /** A flight-filter value: a string, or a string array joined with spaces. */
  filterText(key: string): string | undefined {
    const value = this.read(key);
    if (Array.isArray(value)) return this.stringList(key)?.join(' ');
    return this.string(key);
  }

  object(key: string, section = false): Fields | undefined {
    const value = this.read(key);
    if (value === undefined) return;
    if (!isRecord(value)) {
      if (section) this.unreadable(key);
      return this.flag(key, value);
    }
    return new Fields(value, `${this.path}.${key}`, this.report, this.unreadableSections);
  }

  /** The raw value, for fields read in more than one shape. */
  raw(key: string): unknown {
    return this.read(key);
  }

  sub(path: string, value: Obj): Fields {
    return new Fields(value, `${this.path}.${path}`, this.report, this.unreadableSections);
  }
}

/** Walks an array feed: rows missing their key are skipped; all-skipped is a contract change. */
function parseRows<T>(
  body: unknown,
  feed: Feed,
  report: ParseReporter,
  knownKeys: ReadonlySet<string>,
  parseRow: (row: Fields) => T | undefined,
): FeedRows<T> {
  if (!Array.isArray(body))
    throw feedContractChanged(feed, `expected an array, got ${describeType(body)}`);
  const rows: T[] = [];
  const unreadableSections = new Set<string>();
  let skippedRows = 0;
  for (const item of body) {
    if (!isRecord(item)) {
      skippedRows++;
      continue;
    }
    for (const key of Object.keys(item)) {
      if (!knownKeys.has(key)) report.unknownKey(feed, key);
    }
    const row = parseRow(new Fields(item, `${feed}[]`, report, unreadableSections));
    if (row) rows.push(row);
    else skippedRows++;
  }
  if (body.length > 0 && rows.length === 0) {
    throw feedContractChanged(feed, `none of its ${body.length} rows could be read`);
  }
  return {
    rows,
    skippedRows,
    ...(unreadableSections.size > 0 && { unreadableSections: [...unreadableSections] }),
  };
}

/** `": ALL CONTIGUOUS US DEP"` → `"ALL CONTIGUOUS US DEP"`. */
function stripFlightsPrefix(value: string | undefined): string | undefined {
  const stripped = value?.replace(/^\s*:\s*/, '');
  return stripped?.trim() ? stripped : undefined;
}

/** Length of each delay-profile interval; the FAA lays the intervals on this grid. */
const PROFILE_INTERVAL_MINUTES = 15;
const PROFILE_INTERVAL_MS = PROFILE_INTERVAL_MINUTES * 60_000;

/** ISO 8601 with an explicit offset; a time without one would be read in the host's time zone. */
const OFFSET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Whether `YYYY-MM-DD` is a real calendar day; `Date.parse` rolls `2026-02-30` into March. */
const isCalendarDay = (day: string): boolean => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day);
};

/** Epoch milliseconds of an ISO 8601 time carrying its offset; anything else reads as absent. */
const instant = (value: string | undefined): number | undefined =>
  value !== undefined && OFFSET_TIME.test(value) && isCalendarDay(value.slice(0, 10))
    ? finite(Date.parse(value))
    : undefined;

/** Epoch milliseconds → the feed's own time form, `YYYY-MM-DDTHH:MM:SSZ`. */
const feedTime = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** `dasDelays.dasDelay[]` ordered by `seq` → per-15-minute averages; any unreadable entry drops the profile. */
function parseDelayProfile(dasDelays: Fields, anchor: number): DelayProfile | undefined {
  const rawDelays = dasDelays.raw('dasDelay');
  if (rawDelays === undefined) return;
  const entries = Array.isArray(rawDelays) ? rawDelays : [rawDelays];
  const values: { delay: number; seq: number }[] = [];
  for (const entry of entries) {
    const delay = isRecord(entry) ? finite(entry.delay) : undefined;
    const seq = isRecord(entry) ? finite(entry.seq) : undefined;
    if (delay === undefined || seq === undefined) {
      dasDelays.unreadable('dasDelay');
      return dasDelays.flag('dasDelay[]', entry);
    }
    values.push({ delay, seq });
  }
  if (values.length === 0) return;
  values.sort((a, b) => a.seq - b.seq);
  if (values.some((value, index) => value.seq !== index + 1)) {
    dasDelays.unreadable('dasDelay');
    return;
  }
  return {
    averageDelayMinutes: values.map((v) => v.delay),
    intervalMinutes: PROFILE_INTERVAL_MINUTES,
    startTime: feedTime(anchor),
  };
}

/**
 * A program's `fuelFlowAdvisoryDelayTime` → its cumulative start, verbatim, and its delay profile.
 * The FAA lays the intervals on the quarter-hour grid, so the profile starts at
 * `dasDelays.delayTimeAmount`, else at the quarter-hour floor of the cumulative start: a program
 * that began at 17:55 has its first interval at 17:45. Without either anchor there is no profile.
 */
function parseFuelFlowAdvisoryDelayTime(fields: Fields | undefined): {
  delayProfile?: DelayProfile;
  programStartTime?: string;
} {
  const programStartTime = fields?.string('startTime');
  const dasDelays = fields?.object('dasDelays', true);
  const programStart = instant(programStartTime);
  const anchor =
    instant(dasDelays?.string('delayTimeAmount')) ??
    (programStart === undefined ? undefined : programStart - (programStart % PROFILE_INTERVAL_MS));
  const delayProfile =
    dasDelays && anchor !== undefined ? parseDelayProfile(dasDelays, anchor) : undefined;
  return {
    ...(programStartTime && { programStartTime }),
    ...(delayProfile && { delayProfile }),
  };
}

function parseProbability(value: string | undefined): ProbabilityOfExtension | undefined {
  const lower = value?.trim().toLowerCase();
  return lower === 'low' || lower === 'medium' || lower === 'high' ? lower : undefined;
}

function parseTrend(value: string | undefined): Trend | undefined {
  const lower = value?.trim().toLowerCase();
  return lower === 'increasing' || lower === 'decreasing' ? lower : undefined;
}

/**
 * `"16 minutes"`, `"1 hour and 57 minutes"` → minutes; `undefined` when neither unit follows a count
 * of one to four digits. A count must start the digit run, so a longer one reads as absent rather
 * than as its last four digits, and each pattern runs in linear time on a long digit run.
 */
export function parseDurationMinutes(value: string | undefined): number | undefined {
  if (!value) return;
  const hours = /(?<!\d)(\d{1,4})\s*hours?/i.exec(value)?.[1];
  const minutes = /(?<!\d)(\d{1,4})\s*minutes?/i.exec(value)?.[1];
  if (hours === undefined && minutes === undefined) return;
  return Number(hours ?? 0) * 60 + Number(minutes ?? 0);
}

function parseGroundStop(f: Fields): GroundStop {
  const probabilityOfExtension = parseProbability(f.string('probabilityOfExtension'));
  const includedFacilities = f.stringList('includedFacilities');
  const includedFlights = stripFlightsPrefix(f.string('includedFlights'));
  const advisory = parseAdvisoryLink(f.string('advisoryUrl'));
  const reason = f.string('impactingCondition');
  const startTime = f.string('startTime');
  const endTime = f.string('endTime');
  const updatedAt = f.string('updatedAt');
  const controllingCenter = f.string('center');
  return {
    ...(reason && { reason }),
    ...(startTime && { startTime }),
    ...(endTime && { endTime }),
    ...(probabilityOfExtension && { probabilityOfExtension }),
    ...(includedFacilities && { includedFacilities }),
    ...(updatedAt && { updatedAt }),
    ...(advisory && { advisory }),
    ...(includedFlights && { includedFlights }),
    ...(controllingCenter && { controllingCenter }),
  };
}

function parseGroundDelay(f: Fields): GroundDelayProgram {
  const reason = f.string('impactingCondition');
  const averageDelayMinutes = f.number('avgDelay');
  const maximumDelayMinutes = f.number('maxDelay');
  const startTime = f.string('startTime');
  const endTime = f.string('endTime');
  const updatedAt = f.string('updatedAt');
  const controllingCenter = f.string('center');
  const departureScopeNm = f.number('departureScope');
  const includedFacilities = f.stringList('includedFacilities');
  const includedFlights = stripFlightsPrefix(f.string('includedFlights'));
  const { delayProfile, programStartTime } = parseFuelFlowAdvisoryDelayTime(
    f.object('fuelFlowAdvisoryDelayTime', true),
  );
  const advisory = parseAdvisoryLink(f.string('advisoryUrl'));
  return {
    ...(reason && { reason }),
    ...(averageDelayMinutes !== undefined && { averageDelayMinutes }),
    ...(maximumDelayMinutes !== undefined && { maximumDelayMinutes }),
    ...(startTime && { startTime }),
    ...(programStartTime && { programStartTime }),
    ...(endTime && { endTime }),
    ...(updatedAt && { updatedAt }),
    ...(controllingCenter && { controllingCenter }),
    ...(departureScopeNm !== undefined && { departureScopeNm }),
    ...(includedFacilities && { includedFacilities }),
    ...(includedFlights && { includedFlights }),
    ...(delayProfile && { delayProfile }),
    ...(advisory && { advisory }),
  };
}

/** The smallest delay FAA facilities report; an `averageDelay` below it names no band. */
const MIN_REPORTED_DELAY_MINUTES = 15;

/**
 * Arrival/departure delay band. `arrivalDeparture.min`/`max` when present; otherwise derived from
 * `averageDelay` + `trend` as the 15-minute band beside the average, excluding it (increasing:
 * avg+1 to avg+15; decreasing: avg−15 to avg−1, which the NAS Status User Guide places below the
 * average), and only from an average of at least 15. `averageDelay` itself is never surfaced.
 */
function parseDelayBand(f: Fields): DelayBand {
  const reason = f.string('reason');
  const updatedAt = f.string('updateTime');
  const band = f.object('arrivalDeparture');
  const trend = parseTrend(f.string('trend') ?? band?.string('trend'));
  let minMinutes: number | undefined;
  let maxMinutes: number | undefined;
  if (band) {
    minMinutes = parseDurationMinutes(band.string('min'));
    maxMinutes = parseDurationMinutes(band.string('max'));
  } else {
    const rawAverage = f.raw('averageDelay');
    const average = finite(
      typeof rawAverage === 'string' && /^\s*\d+\s*$/.test(rawAverage)
        ? Number(rawAverage)
        : rawAverage,
    );
    if (average !== undefined && average >= MIN_REPORTED_DELAY_MINUTES) {
      if (trend === 'increasing') {
        minMinutes = average + 1;
        maxMinutes = average + 15;
      } else if (trend === 'decreasing') {
        minMinutes = average - 15;
        maxMinutes = average - 1;
      }
    }
  }
  return {
    ...(reason && { reason }),
    ...(minMinutes !== undefined && { minMinutes }),
    ...(maxMinutes !== undefined && { maxMinutes }),
    ...(trend && { trend }),
    ...(updatedAt && { updatedAt }),
  };
}

/**
 * `DLY 0515-1030` closing a closure's text. Linear: an attempt at each `DLY` walks only the blank
 * run after it or after its times, and neither a digit nor the end of the text can match inside one.
 */
const DAILY_WINDOW = /\bDLY\s+(\d{4})-(\d{4})\s*$/;

const isClockTime = (hhmm: string): boolean =>
  Number(hhmm.slice(0, 2)) <= 23 && Number(hhmm.slice(2)) <= 59;

/** Epoch milliseconds → their time of day, `HHMM` UTC. */
const clockTime = (ms: number): string => new Date(ms).toISOString().slice(11, 16).replace(':', '');

/**
 * The daily window a closure's text ends with, kept only when both times are real and differ and
 * `startTime` and `endTime` fall on the window's start and end, as the FAA sets them. Anything
 * else, a schedule this grammar does not read included, leaves the closure unscheduled.
 */
function parseDailyWindow(
  text: string | undefined,
  startTime: string | undefined,
  endTime: string | undefined,
): DailyWindow | undefined {
  const match = text === undefined ? null : DAILY_WINDOW.exec(text);
  const start = match?.[1];
  const end = match?.[2];
  const from = instant(startTime);
  const until = instant(endTime);
  if (!start || !end || from === undefined || until === undefined || from >= until) return;
  if (!isClockTime(start) || !isClockTime(end) || start === end) return;
  return clockTime(from) === start && clockTime(until) === end ? { end, start } : undefined;
}

/** An `airportClosure` or `freeForm` object; the feed sends both as the same NOTAM record. */
function parseClosure(f: Fields): Closure {
  const notamText = f.string('simpleText');
  const text = f.string('text');
  const notamNumber = f.number('notamNumber');
  const issuedAt = f.string('issuedDate');
  const startTime = f.string('startTime');
  const endTime = f.string('endTime');
  const updatedAt = f.string('updatedAt');
  const dailyWindowUtc = parseDailyWindow(text, startTime, endTime);
  return {
    ...(notamText && { notamText }),
    ...(text && { text }),
    ...(notamNumber !== undefined && { notamNumber }),
    ...(issuedAt && { issuedAt }),
    ...(startTime && { startTime }),
    ...(endTime && { endTime }),
    ...(dailyWindowUtc && { dailyWindowUtc }),
    ...(updatedAt && { updatedAt }),
  };
}

function parseRunwayConfiguration(f: Fields): RunwayConfiguration {
  const arrivalRunways = f.string('arrivalRunwayConfig')?.trim();
  const departureRunways = f.string('departureRunwayConfig')?.trim();
  const arrivalRatePerHour = f.number('arrivalRate');
  const reportedAt = f.string('sourceTimeStamp') ?? f.string('updatedAt');
  return {
    ...(arrivalRunways && { arrivalRunways }),
    ...(departureRunways && { departureRunways }),
    ...(arrivalRatePerHour !== undefined && { arrivalRatePerHour }),
    ...(reportedAt && { reportedAt }),
  };
}

const AIRPORT_ROW_KEYS: ReadonlySet<string> = new Set([
  'airportId',
  'airportLongName',
  'latitude',
  'longitude',
  'groundStop',
  'groundDelay',
  'airportClosure',
  'freeForm',
  'arrivalDelay',
  'departureDelay',
  'airportConfig',
  'deicing',
]);

/** `/api/airport-events` → one normalized row per airport with an active event. */
export function parseAirportEvents(body: unknown, report: ParseReporter): FeedRows<AirportEvents> {
  return parseRows(body, 'airport-events', report, AIRPORT_ROW_KEYS, (f) => {
    const airportId = f.string('airportId')?.trim().toUpperCase();
    if (!airportId) return;
    const airportName = f.string('airportLongName');
    const latitude = f.coordinate('latitude');
    const longitude = f.coordinate('longitude');
    const groundStop = f.object('groundStop', true);
    const groundDelay = f.object('groundDelay', true);
    const closure = f.object('airportClosure', true);
    const freeForm = f.object('freeForm', true);
    const arrivalDelay = f.object('arrivalDelay', true);
    const departureDelay = f.object('departureDelay', true);
    const config = f.object('airportConfig', true);
    const deicing = f.object('deicing', true);
    const deicingStartedAt = deicing?.string('eventTime');
    const deicingExpiresAt = deicing?.string('expTime');
    const deicingUpdatedAt = deicing?.string('updatedAt');
    return {
      airportId,
      ...(airportName && { airportName }),
      ...(latitude !== undefined && { latitude }),
      ...(longitude !== undefined && { longitude }),
      ...(groundStop && { groundStop: parseGroundStop(groundStop) }),
      ...(groundDelay && { groundDelayProgram: parseGroundDelay(groundDelay) }),
      ...(arrivalDelay && { arrivalDelay: parseDelayBand(arrivalDelay) }),
      ...(departureDelay && { departureDelay: parseDelayBand(departureDelay) }),
      ...(closure && { closure: parseClosure(closure) }),
      ...(freeForm && { closureNotam: parseClosure(freeForm) }),
      ...(deicing && {
        deicing: {
          ...(deicingStartedAt && { startedAt: deicingStartedAt }),
          ...(deicingExpiresAt && { expiresAt: deicingExpiresAt }),
          ...(deicingUpdatedAt && { updatedAt: deicingUpdatedAt }),
        },
      }),
      ...(config && { runwayConfiguration: parseRunwayConfiguration(config) }),
    };
  });
}

const ENROUTE_ROW_KEYS: ReadonlySet<string> = new Set([
  'airspaceFlowProgram',
  'advisoryUrl',
  'polygon',
  'circle',
  'line',
  'fcaAirport',
  'fcaArtcc',
  'fcaSectorName',
  'fcaBaseSector',
  'fcaTraconName',
  'fcaBaseTracon',
  'fcaSuaName',
  'fcaFixName',
  'departsAny',
  'arrivesAny',
  'departsNone',
  'arrivesNone',
  'isAnyConditions',
  'fcaHeadingDirection',
  'comments',
]);

/** The constrained area, in the dashboard's precedence; generic `fca` when nothing names it. */
function resolveConstrainedArea(f: Fields): AirspaceFlowProgram['constrainedArea'] {
  const candidates: [ConstrainedAreaType, () => string | undefined][] = [
    ['airport', () => f.object('fcaAirport')?.string('fcaAirportName')],
    ['artcc', () => f.object('fcaArtcc')?.string('fcaArtccName')],
    ['sector', () => f.string('fcaSectorName')],
    ['sector', () => f.string('fcaBaseSector')],
    ['tracon', () => f.string('fcaTraconName')],
    ['tracon', () => f.string('fcaBaseTracon')],
    ['special_use_airspace', () => f.string('fcaSuaName')],
    ['fix', () => f.string('fcaFixName')],
  ];
  for (const [type, read] of candidates) {
    const name = read();
    if (name) return { name, type };
  }
  return { type: 'fca' };
}

/** `/api/enroute-events` → Airspace Flow Programs, keyed on `airspaceFlowProgram.afpName`. */
export function parseEnrouteEvents(
  body: unknown,
  report: ParseReporter,
): FeedRows<AirspaceFlowProgram> {
  return parseRows(body, 'enroute-events', report, ENROUTE_ROW_KEYS, (f) => {
    const afp = f.object('airspaceFlowProgram', true);
    const name = afp?.string('afpName');
    if (!afp || !name) return;
    const reason = afp.string('impactingCondition');
    const averageDelayMinutes = afp.number('avgDelay');
    const startTime = afp.string('startTime');
    const endTime = afp.string('endTime');
    const updatedAt = afp.string('updatedAt');
    const altitudeFloor = afp.string('lowerAltitude');
    const altitudeCeiling = afp.string('upperAltitude');
    const { delayProfile } = parseFuelFlowAdvisoryDelayTime(
      afp.object('fuelFlowAdvisoryDelayTime', true),
    );
    const advisory = parseAdvisoryLink(f.string('advisoryUrl'));
    const departsFrom = f.filterText('departsAny');
    const arrivesTo = f.filterText('arrivesAny');
    const excludedDepartures = f.filterText('departsNone');
    const excludedArrivals = f.filterText('arrivesNone');
    const filtersMatchAny = f.boolean('isAnyConditions');
    const headingDirection = f.string('fcaHeadingDirection');
    const comments = f.string('comments');
    return {
      constrainedArea: resolveConstrainedArea(f),
      name,
      ...(reason && { reason }),
      ...(averageDelayMinutes !== undefined && { averageDelayMinutes }),
      ...(startTime && { startTime }),
      ...(endTime && { endTime }),
      ...(updatedAt && { updatedAt }),
      ...(advisory && { advisory }),
      ...(altitudeFloor && { altitudeFloor }),
      ...(altitudeCeiling && { altitudeCeiling }),
      ...(departsFrom && { departsFrom }),
      ...(arrivesTo && { arrivesTo }),
      ...(excludedDepartures && { excludedDepartures }),
      ...(excludedArrivals && { excludedArrivals }),
      ...(headingDirection && { headingDirection }),
      ...(filtersMatchAny !== undefined && { filtersMatchAny }),
      ...(comments && { comments }),
      ...(delayProfile && { delayProfile }),
    };
  });
}

const QUALIFIER_PATTERN =
  /^(AFTER|UNTIL|BY|BETWEEN)\s+(?:(0[1-9]|[12]\d|3[01])\/((?:[01]\d|2[0-3])[0-5]\d)(?=\s|$)|(\d{4}))/i;
const LIKELIHOODS: ReadonlySet<string> = new Set(['possible', 'probable', 'expected']);

/** `"AFTER 1600\t-BOS GROUND STOP/DELAY PROGRAM EXPECTED"` → text, qualifier, HHMM, likelihood. */
export function parsePlannedEvent(
  event: string,
  time: string | undefined,
  anchorDate?: string,
): PlannedItem {
  const text = event
    .replace(/\t+\s*-?\s*/g, ' ')
    .replace(/^\s*-\s*/, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const clock = time?.trim();
  const match = clock && QUALIFIER_PATTERN.exec(clock);
  // Only split a whole clock in the separate field. A prefix match could discard a window end.
  const separate = match && match[0] === clock ? match : undefined;
  const qualifier = separate ?? QUALIFIER_PATTERN.exec(text);
  const timeQualifier = qualifier?.[1]?.toLowerCase() as TimeQualifier | undefined;
  const selected = clock ? separate : qualifier;
  const timeUtc = selected?.[3] ?? selected?.[4] ?? clock;
  const day = selected?.[2];
  const timeDate =
    day && timeUtc && anchorDate
      ? nearestUtcMinute(
          anchorDate,
          Number(day),
          Number(timeUtc.slice(0, 2)),
          Number(timeUtc.slice(2)),
        )?.slice(0, 10)
      : undefined;
  const lastWord = text.split(/\s+/).at(-1)?.toLowerCase();
  const likelihood = lastWord && LIKELIHOODS.has(lastWord) ? (lastWord as Likelihood) : undefined;
  return {
    text,
    ...(timeQualifier && { timeQualifier }),
    ...(timeDate && { timeDate }),
    ...(timeUtc && { timeUtc }),
    ...(likelihood && { likelihood }),
  };
}

/** One part of a terminal item's identifier group: a 3-character code (`SEA` of `SEA/BFI`). */
const AIRPORT_PART = /^[A-Z0-9]{3}$/;
const GROUND_WORD = /^GROUND\b/;

/**
 * A terminal planned item plus the airports it names: the word right after the qualifier and its
 * time, when `GROUND` follows it, split on `/` (`AFTER 1600 SEA/BFI GROUND STOP …` → SEA, BFI).
 * Every part must be a 3-character code and only parts the NASR directory lists are kept, so a
 * metro area (`NEW YORK METROS GROUND STOP`) or an ARTCC (`ZNY GROUND STOP`) names none.
 */
export function parseTerminalPlannedEvent(
  event: string,
  time: string | undefined,
  anchorDate?: string,
): TerminalPlannedItem {
  const item = parsePlannedEvent(event, time, anchorDate);
  // A qualifier in the separate time field leaves the airport group first in the event.
  const skip = QUALIFIER_PATTERN.test(item.text) ? 2 : 0;
  const [group = '', next = ''] = item.text.split(/\s+/, skip + 2).slice(skip);
  const parts = GROUND_WORD.test(next) ? group.split('/') : [];
  const airports = parts.every((part) => AIRPORT_PART.test(part))
    ? parts.filter((part) => resolveAirportCode(part))
    : [];
  return airports.length > 0 ? { ...item, airports } : item;
}

function parsePlannedList<T extends PlannedItem>(
  f: Fields,
  key: 'terminalPlanned' | 'enRoutePlanned',
  parseItem: (event: string, time: string | undefined, anchorDate?: string) => T,
  anchorDate: string | undefined,
): FeedRows<T> {
  const value = f.raw(key);
  if (value === undefined) return { rows: [], skippedRows: 0 };
  if (!Array.isArray(value)) {
    f.flag(key, value);
    f.unreadable(key);
    return { rows: [], skippedRows: 0 };
  }
  const rows: T[] = [];
  let skippedRows = 0;
  let previous: { event: string; time: string | undefined } | undefined;
  for (const item of value) {
    const row = isRecord(item) ? f.sub(`${key}[]`, item) : undefined;
    const event = row?.string('event');
    if (!row || !event) {
      skippedRows++;
      previous = undefined;
      continue;
    }
    const time = row.string('time');
    // A malformed time is unknown, not evidence that the row is untimed.
    const rawTime = row.raw('time');
    if (
      previous &&
      !time &&
      (rawTime === undefined || typeof rawTime === 'string') &&
      LIKELIHOODS.has(event.trim().toLowerCase())
    ) {
      rows[rows.length - 1] = parseItem(
        `${previous.event.trimEnd()} ${event.trim()}`,
        previous.time,
        anchorDate,
      );
      previous = undefined;
      continue;
    }
    const parsed = parseItem(event, time, anchorDate);
    rows.push(parsed);
    previous = parsed.text && !parsed.likelihood ? { event, time } : undefined;
  }
  if (value.length > 0 && rows.length === 0) {
    throw feedContractChanged(
      'operations-plan',
      `none of its ${value.length} ${key} rows could be read`,
    );
  }
  return { rows, skippedRows };
}

/** `/api/operations-plan` → planned terminal and en-route items plus the plan's advisory ref. */
export function parseOperationsPlan(
  body: unknown,
  report: ParseReporter,
  fetchedAt?: string,
): OperationsPlan & { skippedRows: number } {
  if (
    !isRecord(body) ||
    !('link' in body || 'terminalPlanned' in body || 'enRoutePlanned' in body)
  ) {
    throw feedContractChanged(
      'operations-plan',
      `expected an object with link, terminalPlanned, or enRoutePlanned, got ${describeType(body)}`,
    );
  }
  const unreadableSections = new Set<string>();
  const f = new Fields(body, 'operations-plan', report, unreadableSections);
  const advisory = parseAdvisoryLink(f.string('link'));
  const anchorDate = advisory?.date ?? fetchedAt?.slice(0, 10);
  const terminal = parsePlannedList(f, 'terminalPlanned', parseTerminalPlannedEvent, anchorDate);
  const enRoute = parsePlannedList(f, 'enRoutePlanned', parsePlannedEvent, anchorDate);
  return {
    enRoutePlanned: enRoute.rows,
    skippedRows: terminal.skippedRows + enRoute.skippedRows,
    terminalPlanned: terminal.rows,
    ...(unreadableSections.size > 0 && { unreadableSections: [...unreadableSections] }),
    ...(advisory && { advisory }),
  };
}

/** `/api/miscellaneous-info` → ATCSCC announcement texts. */
export function parseAnnouncements(body: unknown, report: ParseReporter): FeedRows<string> {
  return parseRows(body, 'miscellaneous-info', report, new Set(['event']), (f) =>
    f.string('event'),
  );
}

/** `/api/pacing-airports` → the FAA pacing airports (rows flagged `isPacing: false` excluded). */
export function parsePacingAirports(body: unknown, report: ParseReporter): FeedRows<PacingAirport> {
  const keys = new Set(['airportId', 'timezone', 'isPacing', 'latitude', 'longitude']);
  const parsed = parseRows(body, 'pacing-airports', report, keys, (f) => {
    const airportId = f.string('airportId')?.trim().toUpperCase();
    if (!airportId) return;
    const timezone = f.string('timezone');
    const corrected = airportId === 'PHX' && timezone === 'US/Mountain';
    const latitude = f.coordinate('latitude');
    const longitude = f.coordinate('longitude');
    const isPacing = f.boolean('isPacing');
    return {
      airportId,
      isPacing,
      ...(timezone && { timezone: corrected ? 'America/Phoenix' : timezone }),
      ...(corrected && { reportedTimezone: timezone }),
      ...(latitude !== undefined && { latitude }),
      ...(longitude !== undefined && { longitude }),
    };
  });
  return {
    rows: parsed.rows
      .filter((row) => row.isPacing !== false)
      .map(({ isPacing: _isPacing, ...row }) => row),
    skippedRows: parsed.skippedRows,
  };
}
