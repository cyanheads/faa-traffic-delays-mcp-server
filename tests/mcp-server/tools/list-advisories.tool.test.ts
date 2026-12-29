/**
 * @fileoverview Tests for faa_delays_list_advisories over the real advisory index fixtures: date,
 * category, and control element normalization; paging and its truncation disclosure; the empty,
 * no-match, past-the-end, and skipped-row notices; declared service errors; and format() fidelity
 * on both client surfaces.
 * @module tests/mcp-server/tools/list-advisories.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, rateLimited, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAdvisory } from '@/mcp-server/tools/definitions/get-advisory.tool.js';
import { listAdvisories } from '@/mcp-server/tools/definitions/list-advisories.tool.js';
import { ADVISORY_CATEGORIES } from '@/services/advisory/advisory-ref.js';
import { getAdvisoryService } from '@/services/advisory/advisory-service.js';
import {
  advisoryUrl,
  contentText,
  createClock,
  errorOf,
  hangUntilAborted,
  htmlResponse,
  installServices,
  type Responder,
  readFixture,
  recoveryHint,
} from '../../helpers/faa-fakes.js';
import { withLadder } from '../../helpers/feed-failures.js';
import { fastestCpuMicros } from '../../helpers/measure-thread-cpu.js';

const INDEX = 'https://www.fly.faa.gov/adv/adv_list?whichAdvisories=ATCSCC';
const allUrl = (date: string) => `${INDEX}&advisoryCategory=All&date=${date}`;
const notAllUrl = (date: string, boxes: string) =>
  `${INDEX}&advisoryCategory=NotAll&date=${date}&${boxes}`;

const ALL_URL = allUrl('2026-10-01');
const GROUND_STOP_URL = notAllUrl(
  '2026-10-01',
  'gStop=true&_gDelay=on&_airflow=on&_ctop=on&_route=on&_other=on',
);
const GROUND_STOP_ROUTE_URL = notAllUrl(
  '2026-10-01',
  'gStop=true&_gDelay=on&_airflow=on&_ctop=on&route=true&_other=on',
);
const AFP_URL = notAllUrl(
  '2026-10-01',
  '_gStop=on&_gDelay=on&airflow=true&_ctop=on&_route=on&_other=on',
);
const EVERY_BOX_URL = notAllUrl(
  '2026-10-01',
  'gStop=true&gDelay=true&airflow=true&ctop=true&route=true&other=true',
);

const FIXTURE_PAGES: Record<string, string> = {
  [allUrl('2026-10-13')]: 'advisory-index-2026-10-13.page',
  [ALL_URL]: 'advisory-index-2026-10-01.page',
  [GROUND_STOP_URL]: 'advisory-index-2026-10-01-ground-stop.page',
  [GROUND_STOP_ROUTE_URL]: 'advisory-index-2026-10-01-ground-stop.page',
  [AFP_URL]: 'advisory-index-2026-10-01-airspace-flow-program.page',
  [EVERY_BOX_URL]: 'advisory-index-2026-10-01-all-categories.page',
  [allUrl('2004-06-15')]: 'advisory-index-2004-06-15.page',
  [allUrl('2025-07-14')]: 'advisory-index-2025-07-14.page',
  [allUrl('1999-06-15')]: 'advisory-index-none.page',
};

/** The nine ORD/ZAU advisories of the 2026-10-01 fixture, newest first. */
const ORD_ROWS = [146, 129, 124, 100, 98, 84, 81, 79, 35];

let harness: ReturnType<typeof createFetchMock>;
let services: { dispose: () => void };

function setup(pages: Record<string, Responder>): void {
  harness = createFetchMock(Object.entries(pages).map(([match, respond]) => ({ match, respond })));
  services = installServices({ fetch: harness.fetch, now: createClock().now });
}

const cancellations = (day: string, routes: Record<number, string>) =>
  Object.fromEntries(
    Object.entries(routes).map(([number, name]) => [
      advisoryUrl(Number(number), day),
      () => htmlResponse(`<PRE>${name} HAS BEEN CANCELLED.\n\nREMARKS:</PRE>`),
    ]),
  );

const fixtureRoutes = () => ({
  ...cancellations('10132026', {
    43: 'FCA009:ZMA_CARIBBEAN_NORTHBOUND',
    42: 'FCA008:CAPE_LAUNCH_1B',
    41: 'FCA010:CAPE_LAUNCH_NB_RRTE_MONITOR',
    40: 'FCA007:CAPE_LAUNCH_WEST_COAST_1_PARTIAL',
    39: 'FCA005:NO_AR_ATLANTIC_Y-RTES_TO_MCO_TPA_RSW_AREAS',
    35: 'ROD_TEST',
    34: 'TEST_REROUTE',
    9: 'FCA004:RDU_VIA_ALDAN_DMSTR',
  }),
  ...cancellations('10012026', {
    150: 'DFW_VKTRY_PARTIAL',
    149: 'DFW_EAST_1_SOUTH_FLOW_PARTIAL',
    145: 'FLORIDA_TO_TEXAS_MODIFIED',
    120: 'NE_TO_FLORIDA_VIA_Q75_2_PARTIAL_2',
  }),
  ...Object.fromEntries(
    Object.entries(FIXTURE_PAGES).map(([url, file]) => [
      url,
      () => htmlResponse(readFixture(file)),
    ]),
  ),
});

const indexPage = (rows: string) =>
  `<html><body><TABLE><tr><th class=caption colspan='5'>ATCSCC ADVISORIES FOR 2026-10-01</th></tr>${rows}</TABLE></body></html>`;
const indexRow = (link: string, element: string, title: string, sent: string) =>
  `<tr><td><a href="/adv/adv_otherdis?${link}">x</a></td><td>${element}</td><td>10/01/26</td><td>${title}</td><td>${sent}</td></tr>`;

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
  setup(fixtureRoutes());
});
afterEach(() => {
  services.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const run = (input: Record<string, unknown>) => runToolContract(listAdvisories, input as never);
const structured = (result: Awaited<ReturnType<typeof run>>) =>
  result.structuredContent as Record<string, unknown> & {
    advisories: Record<string, unknown>[];
  };
const numbers = (result: Awaited<ReturnType<typeof run>>) =>
  structured(result).advisories.map((advisory) => advisory.number);
const descending = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => from - i);
const fetchedUrls = () => harness.calls.map((call) => call.request.url);

describe('input', () => {
  it('serves cancellation subjects and control exclusions from the index alone', async () => {
    const date = '2026-10-01';
    const query = 'REROUTE CANCELLATION';
    const result = await run({ date, query });
    expect(numbers(result)).toEqual([150, 149, 145, 120]);
    expect(structured(result)).toMatchObject({ date, totalCount: 4, appliedQuery: query });
    expect(structured(result)).not.toHaveProperty('notice');
    expect(contentText(result)).toContain('ADVZY 150** · DCC · REROUTE CANCELLATION');
    expect(numbers(await run({ date, query: 'DFW', control_element: 'ORD' }))).toEqual([]);
    expect(fetchedUrls()).toEqual([ALL_URL]);
  });

  it('finds the November 30 AFP advisory by a mixed-case control element substring', async () => {
    const date = '2026-11-30';
    const page =
      '<table><tr><th class="caption" colspan="5">ATCSCC ADVISORIES FOR 2026-11-30</th></tr><tr><td><a href="/adv/adv_otherdis?adv_date=11302026&advn=16">016</a></td><td>FCAP93</td><td>11/30/26</td><td>CDM AIRSPACE FLOW PROGRAM CNX</td><td>11/30/26 02:24</td></tr></table>';
    services.dispose();
    setup({ [allUrl(date)]: () => htmlResponse(page) });

    const exact = await run({ date, control_element: 'FCAP93' });
    expect(numbers(exact)).toEqual([16]);
    expect(numbers(await run({ date, control_element: 'cAp93' }))).toEqual([]);

    const found = await run({ date, query: 'cAp93' });
    expect(structured(found)).toMatchObject({
      appliedQuery: 'cAp93',
      totalCount: 1,
      advisories: [
        {
          number: 16,
          date,
          controlElement: 'FCAP93',
          subject: 'CDM AIRSPACE FLOW PROGRAM CNX',
          sentAt: '2026-11-30T02:24:00Z',
        },
      ],
    });
    expect(contentText(found)).toContain('ADVZY 16** · FCAP93 · CDM AIRSPACE FLOW PROGRAM CNX');
    expect(contentText(found)).toContain('**Query:** cAp93');

    const empty = await run({ date, query: 'FCAXDNE' });
    expect(structured(empty)).toMatchObject({ advisories: [], totalCount: 0 });
    expect(contentText(empty)).toContain('No advisories on this page.');
    expect(fetchedUrls()).toEqual([allUrl(date)]);
  });

  it('keeps each field and each title line separate and preserves punctuation', async () => {
    services.dispose();
    const date = '2026-10-01';
    const row = indexRow('advn=2&adv_date=10012026', 'DCC', 'ROUTE<BR>JET_A/B<BR>FCA005', '1200');
    setup({ [ALL_URL]: () => htmlResponse(indexPage(row)) });
    expect(numbers(await run({ date, query: 'jet_a/b' }))).toEqual([2]);
    for (const query of ['jet a/b', 'jet_ab', 'DCC ROUTE', 'ROUTE JET', 'A/B FCA005']) {
      expect(numbers(await run({ date, query }))).toEqual([]);
    }
  });

  it('finds FCA005 in the cancellation prefix and original title, reusing both caches', async () => {
    vi.useFakeTimers();
    const date = '2026-10-13';
    const result = await withLadder(() => run({ date, query: 'fca005' }));
    expect(numbers(result)).toEqual([39, 11]);
    expect(structured(result)).toMatchObject({ totalCount: 2, appliedQuery: 'fca005' });
    expect(structured(result)).not.toHaveProperty('partial');
    expect(contentText(result)).toContain('ADVZY 39** · DCC · REROUTE CANCELLATION');
    expect(contentText(result)).toContain('ADVZY 11');
    expect(numbers(await run({ date, query: 'fca005:no_ar', limit: 1 }))).toEqual([39]);
    expect(fetchedUrls()).toEqual([
      allUrl(date),
      ...[43, 42, 41, 40, 39, 35, 34, 9].map((number) => advisoryUrl(number, '10132026')),
    ]);
  });
  it.each(['', '  ', null])('treats query %j as unset', async (query) => {
    const result = await run({ date: '2026-10-01', query });
    expect(result.isError).toBeFalsy();
    expect(structured(result)).not.toHaveProperty('appliedQuery');
  });
  it('combines query, categories, and control element before repeated page slices', async () => {
    const input = {
      date: '2026-10-01',
      categories: ['ground_stop'],
      control_element: 'KORD',
      query: 'ground stop',
      limit: 1,
    };
    const first = await run(input);
    const second = await run({ ...input, offset: 1 });
    expect(numbers(first)).toEqual([129]);
    expect(numbers(second)).toEqual([124]);
    expect(structured(first)).toMatchObject({ totalCount: 4, nextOffset: 1 });
    expect(structured(second)).toMatchObject({ totalCount: 4, nextOffset: 2 });
    const past = await run({ ...input, offset: 999 });
    expect(numbers(past)).toEqual([]);
    expect(contentText(past)).toContain('past the last matching advisory');
  });
  it.each([
    ['PURACE', 'PURACÉ'],
    ['PURACÉ', 'purace'],
    ['Purace\u0301', 'PURACE'],
    ['BULLETIN - FUEGO', 'BULLETIN – FUEGO'],
    ['BULLETIN — FUEGO', 'bulletin \u00a0 −  fuego'],
    ['“FCA” ‘O’HARE’', "\"FCA\" 'O'HARE'"],
    ["\"FCA\" 'O'HARE'", '“FCA” ‘O’HARE’'],
  ])('matches %s against %s in each field without rewriting the result', async (value, query) => {
    services.dispose();
    const rows = [
      indexRow('advn=3&adv_date=10012026', 'DCC', value, '1200'),
      indexRow('advn=2&adv_date=10012026', 'DCC', `ROUTE<BR>${value}`, '1150'),
      indexRow('advn=1&adv_date=10012026', value, 'ROUTE', '1140'),
    ];
    setup({ [ALL_URL]: () => htmlResponse(indexPage(rows.join(''))) });
    const result = await run({ date: '2026-10-01', query: `  ${query}  ` });
    expect(structured(result)).toMatchObject({
      appliedQuery: query,
      totalCount: 3,
      advisories: [{ subject: value }, { details: [value] }, { controlElement: value }],
    });
    expect(contentText(result)).toContain(value);
    expect(contentText(result)).toContain(`**Query:** ${query}`);
  });

  it.each(['\u0301', ' \u0301 \u0308 '])(
    'rejects an empty folded query %j before I/O',
    async (query) => {
      const result = await run({ date: '2026-10-01', query });
      expect(harness.calls).toHaveLength(0);
      expect(errorOf(result).data?.reason).toBe('invalid_arguments');
      expect(contentText(result)).toContain('query');
    },
  );

  it('uses a literal query, reports no match on both surfaces, and tolerates missing titles', async () => {
    services.dispose();
    setup({
      [ALL_URL]: () =>
        htmlResponse(indexPage(indexRow('advn=1&adv_date=10012026', 'DCC', '', '1200'))),
    });
    const result = await run({ date: '2026-10-01', query: '.*' });
    expect(numbers(result)).toEqual([]);
    expect(structured(result)).toMatchObject({ totalCount: 0, appliedQuery: '.*' });
    const notice =
      'No advisory issued on 2026-10-01 (UTC) matches query .*. Call faa_delays_list_advisories without query or broaden the filters.';
    expect(structured(result).notice).toBe(notice);
    const tokens = new MarkdownIt('commonmark').parse(contentText(result), {});
    const quote = tokens.findIndex((token) => token.type === 'blockquote_open');
    expect(quote).toBeGreaterThanOrEqual(0);
    expect(tokens[quote + 2]?.children?.map((token) => [token.type, token.content])).toEqual([
      ['text', notice],
    ]);
  });
  it('filters subject text before paging and echoes the trimmed query on both surfaces', async () => {
    vi.useFakeTimers();
    const result = await withLadder(() =>
      run({ date: '2026-10-01', query: '  ground stop  ', limit: 1 }),
    );
    expect(result.isError).toBeFalsy();
    expect(structured(result).appliedQuery).toBe('ground stop');
    expect(structured(result).advisories).toHaveLength(1);
    expect(String(structured(result).advisories[0]?.subject).toLowerCase()).toContain(
      'ground stop',
    );
    expect(contentText(result)).toContain('**Query:** ground stop');
  });
  const parse = (input: Record<string, unknown>) => listAdvisories.input.safeParse(input);

  it.each(['\u0301\u0327', '  \r\n'])(
    'bounds query normalization CPU for repeated %j',
    { timeout: 0 },
    (unit) => {
      const prepare = (size: number) => {
        const input = { query: `x${unit.repeat(size / unit.length)}\ny` };
        return () => parse(input);
      };
      const baseline = prepare(5_000);
      for (const size of [10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
        const probe = prepare(size);
        let growth = Infinity;
        for (let round = 0; round < 3; round++) {
          const small = fastestCpuMicros(baseline, 8, 3);
          const large = fastestCpuMicros(probe, 1, 3);
          expect(large).toBeLessThan(size * 0.5);
          growth = Math.min(growth, large / small);
        }
        expect(growth).toBeLessThan(256);
      }
    },
  );

  it('defaults limit to 50 and offset to 0, and leaves every filter unset', () => {
    expect(parse({}).data).toEqual({ limit: 50, offset: 0 });
  });

  it.each([
    ['2026-10-01', '2026-10-01'],
    ['10/01/2026', '2026-10-01'],
    ['10/1/2026', '2026-10-01'],
    ['  2004-06-15 ', '2004-06-15'],
    ['', undefined],
    ['   ', undefined],
    [null, undefined],
  ])('reads date %j as %j', (date, expected) => {
    const parsed = parse({ date });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.date).toBe(expected);
  });

  it.each([
    ['an impossible date', '2026-02-30'],
    ['a two-digit year', '10/01/26'],
    ['a far-future date', '9999-12-31'],
    ['a number', 20261001],
  ])('rejects date %s', (_label, date) => {
    expect(parse({ date }).success).toBe(false);
  });

  it.each([
    ['gs', ['ground_stop']],
    ['GS, gdp', ['ground_stop', 'ground_delay_program']],
    ['gs gdp afp', ['ground_stop', 'ground_delay_program', 'airspace_flow_program']],
    ['ground stop, route', ['ground_stop', 'route']],
    [
      ',, ground stop , , gdp afp,',
      ['ground_stop', 'ground_delay_program', 'airspace_flow_program'],
    ],
    ['ground-delay-program', ['ground_delay_program']],
    [['AFP', 'airspace_flow_program', ' afp '], ['airspace_flow_program']],
    [
      ['CTOP', 'Other'],
      ['ctop', 'other'],
    ],
    ['', undefined],
    [' \t ', undefined],
    [[], undefined],
    [null, undefined],
  ])('reads categories %j as %j', (categories, expected) => {
    const parsed = parse({ categories });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.categories).toEqual(expected);
  });

  it.each([
    ['an unknown category', ['reroute']],
    ['an unknown category in a string', 'gs, bogus'],
    ['a number', 7],
  ])('rejects categories with %s', (_label, categories) => {
    expect(parse({ categories }).success).toBe(false);
  });

  it.each([',', ' , , '])(
    'rejects categories %j before I/O and lists the options',
    async (categories) => {
      const result = await run({ date: '2026-10-01', categories });
      expect(harness.calls).toHaveLength(0);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
      expect(contentText(result)).toContain('categories');
      for (const category of ADVISORY_CATEGORIES) expect(contentText(result)).toContain(category);
    },
  );

  it('bounds an oversized category list to a handful of issues', () => {
    const categories = Array.from({ length: 50 }, (_, i) => `bogus_${i}`);
    const parsed = parse({ categories });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.length).toBeLessThanOrEqual(7);
  });

  it.each([
    [' kord ', 'KORD'],
    ['ord/zau', 'ORD/ZAU'],
    ['', undefined],
    ['  ', undefined],
    [null, undefined],
  ])('reads control_element %j as %j', (control_element, expected) => {
    const parsed = parse({ control_element });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.control_element).toBe(expected);
  });

  it.each([
    ['limit 0', { limit: 0 }],
    ['a negative limit', { limit: -1 }],
    ['a fractional limit', { limit: 2.5 }],
    ['a negative offset', { offset: -1 }],
    ['a control_element over 64 characters', { control_element: 'X'.repeat(65) }],
  ])('rejects %s', (_label, input) => {
    expect(parse(input).success).toBe(false);
  });

  it.each([201, 500, 999, 1000])('accepts limit %i, above 200', (limit) => {
    expect(parse({ limit }).data).toEqual({ limit, offset: 0 });
  });

  it.each([
    ['a malformed date', { date: '2026-13-01' }],
    ['an unknown category', { categories: ['reroute'] }],
    ['limit 0', { limit: 0 }],
    ['a negative limit', { limit: -1 }],
    ['a fractional limit', { limit: 2.5 }],
  ])('rejects %s on the wire as InvalidParams, before any request', async (_label, input) => {
    const result = await run(input);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(harness.calls).toHaveLength(0);
  });

  it('advertises limit with a floor of 1 and no ceiling or assumed whole-date value', () => {
    const schema = z.toJSONSchema(listAdvisories.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
    };

    expect(schema.properties.limit).toEqual({
      default: 50,
      description:
        'Advisories per page (default 50). A number can have distinct entries. Follow nextOffset while present.',
      maximum: Number.MAX_SAFE_INTEGER,
      minimum: 1,
      type: 'integer',
    });
    expect(schema.properties.offset).toMatchObject({
      maximum: Number.MAX_SAFE_INTEGER,
      minimum: 0,
    });
  });

  describe('today', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2004-06-15T23:30:00Z'));
    });

    it.each([
      ['omitted', {}],
      ['blank', { date: '' }],
      ['whitespace', { date: '  ' }],
    ])('reads today (UTC) when date is %s, and echoes it', async (_label, input) => {
      const result = await run(input);

      expect(result.isError).toBeFalsy();
      expect(structured(result).date).toBe('2004-06-15');
      expect(fetchedUrls()).toEqual([allUrl('2004-06-15')]);
    });

    it('accepts tomorrow (UTC), for a caller whose clock runs ahead of UTC', () => {
      expect(parse({ date: '2004-06-16' }).success).toBe(true);
    });

    it('rejects the day after tomorrow (UTC) before any request', async () => {
      const result = await run({ date: '2004-06-17' });

      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(contentText(result)).toContain('later than tomorrow');
      expect(harness.calls).toHaveLength(0);
    });
  });
});

describe('UTC ranges and reroute cancellations', () => {
  const date = '2026-12-03';
  const previous = '2026-12-02';
  const range = { start_date: previous, end_date: date };
  const query = 'IAH_DOOBI_SOUTH_PARTIAL';
  const page = advisoryUrl(39, '12032026');
  const candidate = indexRow('advn=39&adv_date=12032026', 'DCC', 'REROUTE CANCELLATION', '');
  const original = indexRow('advn=23&adv_date=12032026', 'DCC', `ROUTE<BR>NAME: ${query}`, '');
  const empty = () => htmlResponse(readFixture('advisory-index-none.page'));
  const gone = () => new Response('gone', { status: 404 });
  const replaceRoutes = (routes: Parameters<typeof setup>[0]) => {
    services.dispose();
    setup(routes);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T23:59:00Z'));
  });

  it.each([
    [{ start_date: previous }, 'together'],
    [{ end_date: date, start_date: '  ' }, 'together'],
    [{ ...range, date }, 'instead of date'],
    [{ ...range, start_date: date, end_date: previous }, 'on or before'],
    [{ ...range, end_date: '2026-12-04' }, 'later than tomorrow'],
    [{ ...range, start_date: '2026-11-31' }, 'real UTC date'],
    [{ ...range, start_date: '2026-11-13' }, '20'],
  ] as const)('rejects %j before a request', async (input, hint) => {
    const result = await run(input);
    expect(errorOf(result).data?.reason).toBe('invalid_arguments');
    expect(contentText(result)).toContain(hint);
    expect(fetchedUrls()).toEqual([]);
  });

  it('reads equal endpoints including tomorrow and counts a successfully empty day', async () => {
    replaceRoutes({ [allUrl(date)]: empty });
    const result = await run({ date: '', start_date: '12/3/2026', end_date: date });
    expect(structured(result)).toMatchObject({
      date,
      startDate: date,
      endDate: date,
      daysRead: [date],
      daysUnavailable: [],
      totalCount: 0,
    });
    expect(contentText(result)).toContain('Days read:** 2026-12-03');
    expect(contentText(result)).toContain('Days unavailable:** none');
    expect(contentText(result)).toContain('lists no ATCSCC advisories');
  });

  it('pages filtered resends once, preserving every known time alongside partial coverage', async () => {
    const send = (time: string) =>
      indexRow('advn=39&adv_date=12032026', 'DCC', 'REROUTE CANCELLATION', time);
    replaceRoutes({
      [allUrl(date)]: () =>
        htmlResponse(
          indexPage(
            send('12/03/26 11:57') + original + send('12/03/26 11:55') + send('12/03/26 11:56'),
          ),
        ),
      [allUrl(previous)]: gone,
      ...cancellations('12032026', { 39: query }),
    });
    const input = { ...range, query, limit: 1 };
    const first = await withLadder(() => run(input));
    expect(structured(first)).toMatchObject({
      partial: true,
      totalCount: 2,
      nextOffset: 1,
      advisories: [
        {
          number: 39,
          sentAt: '2026-12-03T11:55:00Z',
          resentAt: ['2026-12-03T11:56:00Z', '2026-12-03T11:57:00Z'],
        },
      ],
    });
    expect(contentText(first)).toContain(
      'sent 2026-12-03T11:55:00Z · resent 2026-12-03T11:56:00Z, 2026-12-03T11:57:00Z',
    );
    const last = await withLadder(() => run({ ...input, offset: 1 }));
    expect(numbers(last)).toEqual([23]);
    expect(structured(last)).not.toHaveProperty('nextOffset');
    expect(structured(last).advisories[0]).not.toHaveProperty('resentAt');
    expect(numbers(await withLadder(() => run({ ...input, offset: 2 })))).toEqual([]);
  });

  it('groups permanent coverage gaps without prescribing a retry', async () => {
    replaceRoutes({
      [allUrl(date)]: () =>
        htmlResponse(
          indexPage(
            `${candidate}${candidate.replace('39', '38')}${candidate.replace('39', '37')}<tr><td>x`,
          ),
        ),
      [allUrl(previous)]: gone,
      [page]: () => htmlResponse('NO Advisory.'),
      [advisoryUrl(38, '12032026')]: () => htmlResponse('<PRE>REMARKS:</PRE>'),
      [advisoryUrl(37, '12032026')]: gone,
    });
    const result = await withLadder(() => run({ ...range, query }));
    expect(structured(result)).not.toHaveProperty('retryAfter');
    for (const notice of [structured(result).notice, contentText(result)]) {
      expect(notice).toContain('FAA layout or path changed (2026-12-02)');
      expect(notice).toContain('1 missing page');
      expect(notice).toContain('1 unrecognized opening line');
      expect(notice).toContain('1 — FAA layout or path changed');
      expect(notice).toContain('1 FAA advisory index row');
      expect(notice).not.toMatch(/retry|minute/i);
    }
  });

  it.each([0, 90])(
    'reports a remaining wait of %i seconds for single-date cancellations',
    async (retryAfter) => {
      replaceRoutes({
        [allUrl(date)]: () => htmlResponse(indexPage(candidate)),
      });
      vi.spyOn(getAdvisoryService(), 'getCancellation').mockRejectedValueOnce(
        rateLimited('shed', { reason: 'pacer_shed', retryAfter }),
      );
      const result = await withLadder(() => run({ date, query }));
      expect(structured(result)).toMatchObject({ partial: true, totalCount: 0, retryAfter });
      expect(contentText(result)).toContain(`Retry after ${retryAfter} s`);
    },
  );

  it('ages the longest known wait while subsequent real page checks run', async () => {
    vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(candidate + original)),
      [allUrl(previous)]: gone,
      [page]: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2100));
        return new Response('slow', { status: 429, headers: { 'Retry-After': '60' } });
      },
    });
    vi.spyOn(getAdvisoryService(), 'listAdvisories').mockRejectedValueOnce(
      rateLimited('shed', { reason: 'pacer_shed', retryAfter: 90 }),
    );
    const result = await withLadder(() =>
      run({ start_date: previous, end_date: '2026-12-04', query }),
    );
    expect(structured(result)).toMatchObject({ partial: true, retryAfter: 87, totalCount: 1 });
    expect(contentText(result)).toContain('Retry after 87 s.');
    for (const notice of [structured(result).notice, contentText(result)]) {
      expect(notice).toContain('local pacing (2026-12-04)');
      expect(notice).toContain('FAA layout or path changed (2026-12-02)');
      expect(notice).toContain('1 — FAA rate limit');
      expect(notice).toContain('Retry with the same filters and offset 0');
    }
  });

  it('combines filtered days before paging and prints even the end date beside its rows', async () => {
    const url = (day: string) =>
      notAllUrl(day, '_gStop=on&gDelay=true&_airflow=on&_ctop=on&_route=on&_other=on');
    const newest = url('2026-11-05');
    const oldest = url('2026-11-04');
    const issue = (day: string, ids: number[]) => () =>
      htmlResponse(
        indexPage(
          ids
            .map((id) =>
              indexRow(`advn=${id}&adv_date=${day}`, 'SAN/ZLA', 'GROUND DELAY PROGRAM', ''),
            )
            .join('') +
            indexRow(`advn=100&adv_date=${day}`, 'ORD/ZAU', 'GROUND DELAY PROGRAM', '') +
            indexRow(`advn=99&adv_date=${day}`, 'SAN/ZLA', 'OTHER', ''),
        ),
      );
    replaceRoutes({
      [newest]: issue('11052026', [26, 27]),
      [oldest]: issue('11042026', [71, 35, 33]),
    });
    const input = {
      start_date: ' 11/4/2026 ',
      end_date: '2026-11-05',
      categories: 'gdp',
      control_element: 'KSAN',
      query: 'delay',
      limit: 2,
    };
    const first = await withLadder(() => run(input));
    expect(structured(first)).toMatchObject({
      date: '2026-11-05',
      startDate: '2026-11-04',
      endDate: '2026-11-05',
      daysRead: ['2026-11-05', '2026-11-04'],
      daysUnavailable: [],
      totalCount: 5,
      nextOffset: 2,
      truncated: true,
      shown: 2,
      cap: 2,
    });
    expect(numbers(first)).toEqual([27, 26]);
    expect(contentText(first)).toContain('2026-11-04 through 2026-11-05');
    expect(contentText(first)).toContain('ADVZY 27** · 2026-11-05 · SAN/ZLA');
    expect(contentText(first)).toContain('**Next offset:** 2');
    expect(contentText(first)).toContain('**5 total**');
    const second = await run({ ...input, offset: 2 });
    expect(numbers(second)).toEqual([71, 35]);
    expect(contentText(second)).toContain('ADVZY 71** · 2026-11-04 · SAN/ZLA');
    expect(numbers(await run({ ...input, offset: 4 }))).toEqual([33]);
    expect(contentText(await run({ ...input, offset: 5 }))).toContain(
      'past the last matching advisory',
    );
    expect(fetchedUrls()).toEqual([newest, oldest]);
  });

  it('uses the linked date for a plain route name, searches the whole opening statement and excludes remarks', async () => {
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(original)),
      [allUrl(previous)]: () => htmlResponse(indexPage(candidate)),
      [page]: () =>
        htmlResponse(
          `<PRE> \r\n\t${query}   HAS BEEN CANCELLED.\rREMARKS: CANCELS ADVZY 023</PRE>`,
        ),
    });
    const result = await withLadder(() => run({ ...range, query }));
    expect(numbers(result)).toEqual([23, 39]);
    expect(contentText(result)).toContain('ADVZY 39** · 2026-12-03 · DCC');
    expect(numbers(await run({ ...range, query: 'partiál has been cancelled.' }))).toEqual([39]);
    const negative = await run({ ...range, query: 'CANCELS ADVZY 023' });
    expect(numbers(negative)).toEqual([]);
    expect(structured(negative)).not.toHaveProperty('partial');
    expect(contentText(negative)).toContain('without query or broaden the filters');
    expect(fetchedUrls()).toEqual([allUrl(date), allUrl(previous), page]);
  });

  it.each([
    ['miss', () => htmlResponse('NO Advisory.')],
    ['missing text', () => htmlResponse('<PRE> </PRE>')],
    [
      'other prose',
      () => htmlResponse(`<PRE>${query} WAS CHANGED\n${query} HAS BEEN CANCELLED.</PRE>`),
    ],
    ['remarks', () => htmlResponse(`<PRE>REMARKS: ${query} HAS BEEN CANCELLED.</PRE>`)],
    ['no name', () => htmlResponse('<PRE>HAS BEEN CANCELLED.</PRE>')],
    ['404', gone],
    ['outage', () => new Response('down', { status: 503 })],
  ] as const)(
    'qualifies both positive and zero totals when the cancellation is unusable (%s)',
    async (_label, respond) => {
      replaceRoutes({
        [allUrl(date)]: () => htmlResponse(indexPage(candidate + original)),
        [allUrl(previous)]: empty,
        [page]: respond,
      });
      const partial = await withLadder(() => run({ ...range, query }));
      expect(numbers(partial)).toEqual([23]);
      expect(structured(partial)).toMatchObject({
        daysRead: [date, previous],
        daysUnavailable: [],
        partial: true,
        totalCount: 1,
      });
      expect(contentText(partial)).toContain('1 reroute cancellation');
      if (_label === 'outage') {
        expect(structured(partial).notice).toContain('FAA service unavailable');
        expect(contentText(partial)).toContain('about a minute');
      }
      const zero = await withLadder(() => run({ date, query: 'CANCELLED.' }));
      expect(structured(zero)).toMatchObject({ partial: true, totalCount: 0, advisories: [] });
      expect(structured(zero).notice).toContain('offset 0');
      expect(contentText(zero)).toContain('Partial');
      expect(contentText(zero)).not.toContain('No advisories');
      expect(contentText(zero)).not.toContain('matches query');
    },
  );

  it('keeps spaces, quotation marks and dashes searchable in the opening route name', async () => {
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(candidate)),
      [page]: () => htmlResponse('<PRE>“O’HARE” – PURACÉ HAS BEEN CANCELLED.</PRE>'),
    });
    const result = await withLadder(() => run({ date, query: '"O\'Hare" - Purace' }));
    expect(numbers(result)).toEqual([39]);
    expect(structured(result)).not.toHaveProperty('partial');
  });

  it('propagates a caller-input failure instead of treating it as an unavailable day', async () => {
    replaceRoutes({ [allUrl(previous)]: empty });
    vi.spyOn(getAdvisoryService(), 'listAdvisories').mockRejectedValueOnce(
      validationError('Invalid request'),
    );
    const result = await withLadder(() => run(range));
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ValidationError);
    expect(contentText(result)).toContain('Invalid request');
  });

  it('preserves paging, gaps, and skipped counts together even on a truncated page', async () => {
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(`${candidate}${original}<tr><td>x`)),
      [allUrl(previous)]: gone,
    });
    const first = await withLadder(() => run({ ...range, limit: 1 }));
    expect(structured(first)).toMatchObject({
      daysRead: [date],
      daysUnavailable: [previous],
      partial: true,
      nextOffset: 1,
      truncated: true,
      totalCount: 2,
      shown: 1,
      cap: 1,
    });
    const text = contentText(first);
    expect(text).toContain('Partial');
    expect(text).toContain('**2 total**');
    expect(text).toContain('**Next offset:** 1');
    expect(text).toContain('Days unavailable:** 2026-12-02');
    expect(text).toContain('1 FAA advisory index row');
    expect(text).toContain('offset 0');
    const beyond = await withLadder(() => run({ ...range, offset: 5 }));
    expect(contentText(beyond)).not.toContain('past the last matching');
    expect(structured(beyond).notice).toContain('offset 0');
  });

  it('keeps an empty index when the other day is throttled without inferring an empty range', async () => {
    replaceRoutes({
      [allUrl(date)]: empty,
      [allUrl(previous)]: () =>
        new Response('slow', { headers: { 'retry-after': '300' }, status: 429 }),
    });
    const result = await withLadder(() => run(range));
    expect(structured(result)).toMatchObject({
      daysRead: [date],
      daysUnavailable: [previous],
      partial: true,
      totalCount: 0,
    });
    expect(contentText(result)).toContain('Partial');
    expect(contentText(result)).not.toContain('lists no');
    expect(structured(result)).toHaveProperty('retryAfter', 300);
    expect(contentText(result)).toContain('FAA rate limit (2026-12-02)');
  });

  it('qualifies a filtered miss when rows were skipped even with every index available', async () => {
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(`${original}<tr><td>x`)),
      [allUrl(previous)]: () => htmlResponse(indexPage(`${original}<tr><td>y`)),
    });
    const result = await withLadder(() => run({ ...range, query: 'OTHER' }));
    expect(structured(result)).toMatchObject({ daysUnavailable: [], partial: true, totalCount: 0 });
    expect(contentText(result)).toContain('2 FAA advisory index rows');
    expect(contentText(result)).toContain('offset 0');
    expect(contentText(result)).not.toContain('matches query');
  });

  it('surfaces a declared failure and recovery if every index fails', async () => {
    replaceRoutes({ [allUrl(date)]: gone, [allUrl(previous)]: () => htmlResponse('offline') });
    const mixed = await withLadder(() => run(range));
    expect(errorOf(mixed).data?.reason).toBe('advisory_contract_changed');
    expect(contentText(mixed)).toContain('faa_delays_get_advisory');

    replaceRoutes({ [allUrl(date)]: gone, [allUrl(previous)]: gone });
    const result = await withLadder(() => run(range));
    expect(errorOf(result).data?.reason).toBe('advisory_contract_changed');
    expect(recoveryHint(errorOf(result))).toContain('faa_delays_get_advisory');
    expect(contentText(result)).toContain('advisory_contract_changed');
    expect(fetchedUrls()).toEqual([allUrl(date), allUrl(previous)]);
  });

  const days = descending(20, 1).map((n) => `2026-11-${String(n).padStart(2, '0')}`);
  const max = { start_date: '2026-11-01', end_date: '2026-11-20' };
  it('reports all nineteen paced dates in order and recovers with the same filters at offset zero', async () => {
    const october = descending(31, 13).map((day) => `2026-10-${day}`);
    replaceRoutes(
      Object.fromEntries(
        [...days, ...october].map((day) => [
          allUrl(day),
          () =>
            htmlResponse(
              indexPage(original.replace('12032026', `${day.slice(5, 7)}${day.slice(8)}2026`)),
            ),
        ]),
      ),
    );
    const input = { start_date: '2026-10-13', end_date: '2026-11-01', query, limit: 1 };
    const partial = await withLadder(async () => {
      await run(max);
      return run(input);
    });
    expect(structured(partial)).toMatchObject({
      daysRead: ['2026-11-01'],
      daysUnavailable: october,
      partial: true,
      retryAfter: 51,
      totalCount: 1,
    });
    expect(contentText(partial)).toContain(`local pacing (${october.join(', ')})`);
    expect(harness.calls).toHaveLength(20);
    const complete = await withLadder(() => run(input));
    expect(structured(complete)).toMatchObject({
      totalCount: 20,
      daysUnavailable: [],
      nextOffset: 1,
    });
    expect(structured(complete)).not.toHaveProperty('retryAfter');
    expect(structured(complete)).not.toHaveProperty('partial');
    expect(harness.calls).toHaveLength(39);
  });

  it('shares a cancellation page with a direct reader and a second search', async () => {
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(candidate + original)),
      ...cancellations('12032026', { 39: query }),
    });
    const first = run({ date, query });
    await vi.advanceTimersByTimeAsync(100);
    const second = run({ date, query: 'HAS BEEN' });
    const direct = runToolContract(getAdvisory, { date, advisory_number: 39 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(numbers(await first)).toEqual([39, 23]);
    expect(numbers(await second)).toEqual([39]);
    expect((await direct).structuredContent).toMatchObject({ found: true });
    expect(fetchedUrls()).toEqual([allUrl(date), page]);
  });

  it('keeps a host slot for another index when cancellation pages hang', async () => {
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(candidate + candidate.replace('39', '38'))),
      [page]: hangUntilAborted,
      [advisoryUrl(38, '12032026')]: hangUntilAborted,
      [allUrl(previous)]: () => htmlResponse(indexPage(original)),
    });
    const search = run({ date, query });
    await vi.advanceTimersByTimeAsync(1_100);
    const neighbor = run({ date: previous });
    await vi.advanceTimersByTimeAsync(500);
    const starts = fetchedUrls();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(starts).toEqual([allUrl(date), page, allUrl(previous)]);
    expect(numbers(await neighbor)).toEqual([23]);
    expect(structured(await search)).toMatchObject({ partial: true, totalCount: 0 });
    expect(contentText(await search)).toContain('2 reroute cancellations');
  });

  it('keeps cached matches and direct reads available while a different search owns the page slot', async () => {
    const another = candidate.replace('39', '38');
    replaceRoutes({
      [allUrl(date)]: () => htmlResponse(indexPage(candidate)),
      [allUrl(previous)]: () =>
        htmlResponse(indexPage(another + another.replace('38', '37') + original)),
      [page]: hangUntilAborted,
      ...cancellations('12032026', { 38: query, 37: query }),
    });
    const first = run({ date, query });
    await vi.advanceTimersByTimeAsync(600);
    const get = (advisory_number: number) =>
      runToolContract(getAdvisory, { date, advisory_number });
    const direct = get(37);
    await vi.advanceTimersByTimeAsync(500);
    expect((await direct).structuredContent).toMatchObject({ found: true });
    const second = run({ date: previous, query });
    await vi.advanceTimersByTimeAsync(500);
    expect(numbers(await second)).toEqual([37, 23]);
    expect(contentText(await second)).toContain('1 reroute cancellation');
    expect(contentText(await second)).toContain('1 busy check');
    expect(contentText(await second)).toContain('about a minute');
    expect(fetchedUrls()).not.toContain(advisoryUrl(38, '12032026'));
    const other = get(38);
    await vi.advanceTimersByTimeAsync(500);
    expect((await other).structuredContent).toMatchObject({ found: true });
    const repeat = await run({ date: previous, query });
    expect(numbers(repeat)).toEqual([38, 37, 23]);
    expect(structured(repeat)).not.toHaveProperty('partial');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(structured(await first).partial).toBe(true);
  });

  it.each([false, true])(
    'resumes after a brief burst unless cancelled (abort: %s)',
    async (abort) => {
      const controller = new AbortController();
      replaceRoutes({
        [allUrl(previous)]: empty,
        [allUrl('2026-12-01')]: empty,
        [allUrl(date)]: () => htmlResponse(indexPage(candidate)),
        ...cancellations('12032026', { 39: query }),
      });
      const burst = Promise.all([run({ date: previous }), run({ date: '2026-12-01' })]);
      await vi.advanceTimersByTimeAsync(600);
      await burst;
      const search = runToolContract(
        listAdvisories,
        { date, query },
        { context: { signal: controller.signal } },
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetchedUrls()).toEqual([allUrl(previous), allUrl('2026-12-01'), allUrl(date)]);
      if (abort) controller.abort(new Error('cancelled while waiting'));
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await search;
      if (abort) {
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(fetchedUrls()).not.toContain(page);
      } else {
        expect(numbers(result)).toEqual([39]);
        expect(contentText(result)).not.toContain('Partial coverage');
      }
    },
  );

  it('preserves the next cold day after a burst of index reads and two name searches', async () => {
    const cold = days.slice(0, 12);
    replaceRoutes({
      ...fixtureRoutes(),
      ...Object.fromEntries(cold.map((day) => [allUrl(day), empty])),
      [allUrl(date)]: () => htmlResponse(indexPage(original)),
    });
    const walk = async () => {
      for (const day of cold.slice(0, 9)) await run({ date: day });
      await run({ date: '2026-10-01' });
      const first = await run({ date: '2026-10-01', query: 'FCAXDNE' });
      for (const day of cold.slice(9)) await run({ date: day });
      const second = await run({ date: '2026-10-13', query: 'FCA005' });
      return { first, second, last: await run({ date }) };
    };
    const { first, second, last } = await withLadder(walk);
    expect(last.structuredContent).toMatchObject({ totalCount: 1 });
    expect(contentText(last)).toContain('ADVZY 23');
    expect(structured(first)).toMatchObject({ partial: true, totalCount: 0 });
    expect(contentText(first)).toContain('4 reroute cancellations');
    expect(numbers(second)).toEqual([11]);
    expect(contentText(second)).toContain('8 reroute cancellations');
    expect(fetchedUrls().every((url) => url.startsWith(INDEX))).toBe(true);
  });

  it.each([false, true])(
    'preserves two windows of independent cold indexes (429: %s)',
    async (throttle) => {
      const dates = [...days, ...days.map((day) => day.replace('-11-', '-10-'))];
      const routes: Record<string, Responder> = {};
      let retried = false;
      for (const [i, day] of dates.entries()) {
        const linked = `${day.slice(5).replace('-', '')}2026`;
        routes[allUrl(day)] = () => {
          if (throttle && i === 5 && !retried) {
            retried = true;
            return new Response('slow', { headers: { 'retry-after': '1' }, status: 429 });
          }
          return htmlResponse(indexPage((candidate + original).replaceAll('12032026', linked)));
        };
        Object.assign(routes, cancellations(linked, { 39: query }));
      }
      replaceRoutes(routes);
      let seed = 73;
      const pending = dates.map((day, i) => {
        seed = (seed * 16807) % 2147483647;
        return new Promise<Awaited<ReturnType<typeof run>>>((resolve) => {
          setTimeout(() => resolve(run({ date: day, query })), i * 3_000 + (seed % 100));
        });
      });
      await vi.advanceTimersByTimeAsync(170_000);
      const results = await Promise.all(pending);
      expect(retried).toBe(throttle);
      expect(results.filter((r) => r.isError)).toHaveLength(0);
      expect(results[0]?.structuredContent).toMatchObject({ totalCount: 2 });
      const incomplete = results.findIndex((r) => structured(r).partial);
      expect(incomplete).toBeGreaterThan(0);
      for (const result of results) {
        if (structured(result).partial) {
          expect(numbers(result)).toEqual([23]);
          expect(contentText(result)).toContain('1 reroute cancellation');
          expect(contentText(result)).toContain('Partial coverage');
        } else {
          expect(numbers(result)).toEqual([39, 23]);
        }
      }
      const retry = await withLadder(() => run({ date: dates[incomplete], query }));
      expect(numbers(retry)).toEqual([39, 23]);
      expect(structured(retry)).not.toHaveProperty('partial');
      expect(contentText(retry)).not.toContain('Partial coverage');
    },
  );

  it('spends the default pacer window on all 20 indexes first, then uses cached indexes to finish', async () => {
    replaceRoutes(
      Object.fromEntries(
        days.flatMap((day) => {
          const linked = `11${day.slice(-2)}2026`;
          return [
            [allUrl(day), () => htmlResponse(indexPage(candidate.replace('12032026', linked)))],
            [
              advisoryUrl(39, linked),
              () => htmlResponse(`<PRE>${query} HAS BEEN CANCELLED.</PRE>`),
            ],
          ];
        }),
      ),
    );
    const result = await withLadder(() => run({ ...max, query }));
    expect(fetchedUrls()).toEqual(days.map(allUrl));
    expect(structured(result)).toMatchObject({
      partial: true,
      daysRead: days,
      daysUnavailable: [],
      totalCount: 0,
    });
    expect(contentText(result)).toContain('20 reroute cancellations');
    expect(contentText(result)).toContain('20 — local pacing');
    expect(structured(result)).toHaveProperty('retryAfter', 51);
    const retry = await withLadder(() => run({ ...max, query, limit: 1000 }));
    expect(structured(retry)).not.toHaveProperty('partial');
    expect(structured(retry).advisories.map((row) => row.date)).toEqual(days);
    expect(harness.calls).toHaveLength(40);
  });

  it('stops a slow range within the shared budget and retains its successful day', async () => {
    replaceRoutes(
      Object.fromEntries(days.map((day, i) => [allUrl(day), i === 0 ? empty : hangUntilAborted])),
    );
    const seen = vi.spyOn(getAdvisoryService(), 'listAdvisories');
    const completed = vi.fn();
    const pending = run(max).then(completed);
    await vi.advanceTimersByTimeAsync(45_001);
    expect(completed).toHaveBeenCalledWith(
      expect.objectContaining({
        structuredContent: expect.objectContaining({
          daysRead: ['2026-11-20'],
          daysUnavailable: days.slice(1),
          partial: true,
        }),
      }),
    );
    expect(seen.mock.calls.length).toBeLessThan(10);
    expect(completed.mock.calls[0]?.[0].structuredContent.notice).toContain('deadline exceeded');
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
  });

  it('includes cancellation page retries in the same budget as slow indexes', async () => {
    const routes = Object.fromEntries(
      descending(10, 1).map((id) => [advisoryUrl(id, '12032026'), hangUntilAborted]),
    );
    const rows = descending(10, 1)
      .map((id) => candidate.replace('advn=39', `advn=${id}`))
      .join('');
    replaceRoutes({
      ...routes,
      [allUrl(date)]: () => htmlResponse(indexPage(original + rows)),
      [allUrl(previous)]: hangUntilAborted,
    });
    const completed = vi.fn();
    const pending = run({ ...range, query }).then(completed);
    await vi.advanceTimersByTimeAsync(45_001);
    expect(completed).toHaveBeenCalledWith(
      expect.objectContaining({
        structuredContent: expect.objectContaining({
          daysRead: [date],
          daysUnavailable: [previous],
          partial: true,
          totalCount: 1,
          notice: expect.stringContaining('10 reroute cancellations'),
        }),
      }),
    );
    expect(fetchedUrls()).toContain(advisoryUrl(10, '12032026'));
    expect(fetchedUrls()).not.toContain(advisoryUrl(1, '12032026'));
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
  });

  it.each(['index', 'detail'])('propagates caller abort during a pending %s', async (phase) => {
    const controller = new AbortController();
    const cancel = () => {
      controller.abort(new Error('client cancelled'));
      return htmlResponse('<PRE>ABORTED</PRE>');
    };
    replaceRoutes({
      [allUrl(date)]: phase === 'index' ? cancel : () => htmlResponse(indexPage(candidate)),
      [allUrl(previous)]: empty,
      [page]: cancel,
    });
    const result = await withLadder(() =>
      runToolContract(
        listAdvisories,
        { ...range, query },
        { context: { signal: controller.signal } },
      ),
    );
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(contentText(result)).toContain('client cancelled');
    expect(fetchedUrls().includes(page)).toBe(phase === 'detail');
  });
});

describe('the 2026-10-01 index', () => {
  it('returns every advisory newest first from one read of the All index', async () => {
    const result = await run({ date: '2026-10-01', limit: 200 });
    const data = structured(result);

    expect(result.isError).toBeFalsy();
    expect(data.date).toBe('2026-10-01');
    expect(numbers(result)).toEqual(descending(154, 1));
    expect(data.totalCount).toBe(154);
    for (const key of ['nextOffset', 'truncated', 'shown', 'cap', 'notice']) {
      expect(data).not.toHaveProperty(key);
    }
    expect(fetchedUrls()).toEqual([ALL_URL]);
  });

  it('reads number and date from the row link and splits the brief title into subject and details', async () => {
    const advisories = structured(await run({ date: '10/01/2026', limit: 200 })).advisories;
    const row = (n: number) => advisories.find((advisory) => advisory.number === n);

    expect(row(152)).toEqual({
      controlElement: 'DCC',
      date: '2026-10-01',
      details: [
        'NAME: IAH_DOOBI_NORTH_PARTIAL',
        'CONSTRAINED AREA: ZHU',
        'VALID: ETD 011830 TO 020000',
      ],
      number: 152,
      sentAt: '2026-10-01T22:27:00Z',
      subject: 'ROUTE RQD /FL',
    });
    expect(row(148)).toEqual({
      controlElement: 'BOS/ZBW',
      date: '2026-10-01',
      number: 148,
      sentAt: '2026-10-01T22:03:00Z',
      subject: 'CDM PROPOSED GROUND DELAY PROGRAM',
    });
    expect(row(98)).toMatchObject({ controlElement: 'ORD/ZAU', number: 98 });
  });

  it("hands each row's number and date to faa_delays_get_advisory as they are", async () => {
    const [first] = structured(await run({ date: '2026-10-01', limit: 1 })).advisories;
    const parsed = getAdvisory.input.safeParse({
      advisory_number: first?.number,
      date: first?.date,
    });
    expect(parsed.data).toEqual({ advisory_number: 154, date: '2026-10-01' });
  });

  describe('paging', () => {
    it('returns 50 advisories by default and discloses the rest', async () => {
      const result = await run({ date: '2026-10-01' });
      const data = structured(result);

      expect(numbers(result)).toEqual(descending(154, 105));
      expect(data).toMatchObject({
        cap: 50,
        nextOffset: 50,
        shown: 50,
        totalCount: 154,
        truncated: true,
      });
      expect(data.notice).toBe(
        '104 more advisories match; call faa_delays_list_advisories again with offset 50 for the next page.',
      );
    });

    it('walks every page past the first with nextOffset, on one upstream read', async () => {
      const seen: unknown[] = [];
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined && pages < 10) {
        const result = await run({ date: '2026-10-01', limit: 40, offset });
        seen.push(...numbers(result));
        offset = structured(result).nextOffset as number | undefined;
        pages++;
      }

      expect(pages).toBe(4);
      expect(seen).toEqual(descending(154, 1));
      expect(harness.calls).toHaveLength(1);
    });

    it('reads a middle page from its offset', async () => {
      const result = await run({ date: '2026-10-01', offset: 50 });
      expect(numbers(result)).toEqual(descending(104, 55));
      expect(structured(result)).toMatchObject({ nextOffset: 100, totalCount: 154 });
    });

    it('stops disclosing truncation on the last page', async () => {
      const result = await run({ date: '2026-10-01', offset: 150 });
      const data = structured(result);

      expect(numbers(result)).toEqual([4, 3, 2, 1]);
      expect(data.totalCount).toBe(154);
      for (const key of ['nextOffset', 'truncated', 'notice']) expect(data).not.toHaveProperty(key);
    });

    it('does not report a page that ends exactly at the last advisory as truncated', async () => {
      const data = structured(await run({ date: '2026-10-01', limit: 154 }));
      expect(data.advisories).toHaveLength(154);
      expect(data).not.toHaveProperty('nextOffset');
      expect(data).not.toHaveProperty('truncated');
    });

    it('reports the one advisory left past a full page', async () => {
      const data = structured(await run({ date: '2026-10-01', limit: 153 }));
      expect(data).toMatchObject({ nextOffset: 153, shown: 153, truncated: true });
      expect(data.notice).toBe(
        '1 more advisory matches; call faa_delays_list_advisories again with offset 153 for the next page.',
      );
    });

    it.each([154, 1000])('names offset %i as past the end', async (offset) => {
      const result = await run({ date: '2026-10-01', offset });
      const data = structured(result);

      expect(data.advisories).toEqual([]);
      expect(data.totalCount).toBe(154);
      expect(data).not.toHaveProperty('nextOffset');
      expect(data.notice).toBe(
        `offset ${offset} is past the last matching advisory (totalCount 154). Call faa_delays_list_advisories with an offset below 154, or 0 for the first page.`,
      );
      expect(contentText(result)).toContain('No advisories on this page.');
    });
  });

  it('serves repeat calls within 60 s from one read, whatever the control element, limit, and offset', async () => {
    await run({ date: '2026-10-01' });
    await run({ date: '2026-10-01', control_element: 'ORD' });
    await run({ date: '2026-10-01', limit: 5, offset: 20 });
    await run({ date: '2026-10-01', control_element: 'DCC', limit: 200 });

    expect(fetchedUrls()).toEqual([ALL_URL]);
  });

  it('keeps a settled nonempty index cached even when a local query matches no rows', async () => {
    vi.useFakeTimers();
    const clock = createClock('2026-10-02T01:01:00Z');
    services.dispose();
    services = installServices({ fetch: harness.fetch, now: clock.now });

    const empty = await withLadder(() => run({ date: '2026-10-01', query: 'FCAXDNE' }));
    expect(structured(empty)).toMatchObject({ advisories: [], totalCount: 0 });
    expect(contentText(empty)).toContain('No advisories on this page.');
    clock.advance(6 * 60 * 60_000 - 1);
    expect(structured(await run({ date: '2026-10-01', limit: 1 }))).toMatchObject({
      totalCount: 154,
      nextOffset: 1,
    });
    const reads = [
      ALL_URL,
      ...[150, 149, 145, 120].map((number) => advisoryUrl(number, '10012026')),
    ];
    expect(fetchedUrls()).toEqual(reads);

    clock.advance(1);
    await run({ date: '2026-10-01', limit: 1 });
    expect(fetchedUrls()).toEqual([...reads, ALL_URL]);
  });
});

describe('a date past 200 advisories (the 276-row 2025-07-14 index)', () => {
  const BUSY_URL = allUrl('2025-07-14');
  const PAGE_KEYS = ['nextOffset', 'truncated', 'shown', 'cap', 'notice'];

  it('pages 200 rows at limit 200 and names the 76 left', async () => {
    const result = await run({ date: '2025-07-14', limit: 200 });
    const data = structured(result);

    expect(numbers(result)).toEqual(descending(276, 77));
    expect(data).toMatchObject({
      cap: 200,
      nextOffset: 200,
      shown: 200,
      totalCount: 276,
      truncated: true,
    });
    expect(data.notice).toBe(
      '76 more advisories match; call faa_delays_list_advisories again with offset 200 for the next page.',
    );
    expect(contentText(result)).toContain('**Next offset:** 200');
  });

  it('serves limit 201 on the wire as a 201-row page', async () => {
    const result = await run({ date: '2025-07-14', limit: 201 });

    expect(result.isError).toBeFalsy();
    expect(numbers(result)).toEqual(descending(276, 76));
    expect(structured(result)).toMatchObject({ cap: 201, nextOffset: 201, totalCount: 276 });
  });

  it('ends the walk on the second limit-200 page', async () => {
    const result = await run({ date: '2025-07-14', limit: 200, offset: 200 });

    expect(numbers(result)).toEqual(descending(76, 1));
    expect(structured(result).totalCount).toBe(276);
    for (const key of PAGE_KEYS) expect(structured(result)).not.toHaveProperty(key);
  });

  it.each([999, 1000])(
    'returns every row at limit %i, with no next page, on one read',
    async (limit) => {
      const result = await run({ date: '2025-07-14', limit });
      const data = structured(result);

      expect(result.isError).toBeFalsy();
      expect(numbers(result)).toEqual(descending(276, 1));
      expect(data.totalCount).toBe(276);
      for (const key of PAGE_KEYS) expect(data).not.toHaveProperty(key);
      const text = contentText(result);
      expect(text).toContain(
        '- **ADVZY 276** · ORD/ZAU · CDM GROUND STOP · sent 2025-07-14T23:59:00Z',
      );
      expect(text).toContain('- **ADVZY 1** · ');
      expect(text).toContain('**276 total**');
      expect(text).not.toContain('Next offset');
      expect(fetchedUrls()).toEqual([BUSY_URL]);
    },
  );

  it('keeps the rows that list no control element, past the first page', async () => {
    const advisories = structured(await run({ date: '2025-07-14', limit: 999 })).advisories;

    expect(
      advisories.filter((advisory) => advisory.controlElement === undefined).map((a) => a.number),
    ).toEqual([194, 97]);
    expect(advisories.find((advisory) => advisory.number === 3)).toEqual({
      controlElement: 'DCC',
      date: '2025-07-14',
      details: ['NAME: SYNTH_ROUTE_003', 'CONSTRAINED AREA: ZNY', 'VALID: ETD 140010 TO 150300'],
      number: 3,
      sentAt: '2025-07-14T00:10:00Z',
      subject: 'ROUTE RQD /FL',
    });
  });
});

describe('control_element', () => {
  it.each(['ORD', 'ord', 'KORD', ' kord ', 'ZAU', 'ORD/ZAU', 'ord/zau', 'KORD/ZAU', 'kord/zau'])(
    '%j selects the nine ORD/ZAU advisories',
    async (control_element) => {
      const result = await run({ date: '2026-10-01', control_element });

      expect(numbers(result)).toEqual(ORD_ROWS);
      expect(structured(result).totalCount).toBe(9);
      expect(structured(result)).not.toHaveProperty('notice');
    },
  );

  it.each([
    ['KORD', 'ORD'],
    ['zau', 'ZAU'],
    ['ord/zau', 'ORD/ZAU'],
    ['KORD/ZAU', 'ORD/ZAU'],
    ['kewr and sats/zny', 'EWR AND SATS/ZNY'],
  ])('echoes %j as the element it matched, %j', async (control_element, applied) => {
    const result = await run({ date: '2026-10-01', control_element });
    expect(structured(result).appliedControlElement).toBe(applied);
    expect(contentText(result)).toContain(`**Control element:** ${applied}`);
  });

  it('maps every ICAO airport part of a multi-part element, past the first', async () => {
    const result = await run({ date: '2026-10-01', control_element: 'KEWR AND SATS/ZNY' });

    expect(numbers(result)).toEqual([127]);
    expect(structured(result).appliedControlElement).toBe('EWR AND SATS/ZNY');
  });

  it('names the mapped element when a pair with an ICAO part matches nothing', async () => {
    const result = await run({ date: '2026-10-01', control_element: 'KORD/ZNY' });
    const data = structured(result);

    expect(data.advisories).toEqual([]);
    expect(data.notice).toBe(
      'No advisory issued on 2026-10-01 (UTC) has control element ORD/ZNY, out of 154 read. Call faa_delays_list_advisories without control_element to list them.',
    );
    expect(contentText(result)).toContain('control element ORD/ZNY, out of 154 read');
  });

  it.each([
    ['PHLC', [154]],
    ['ZNY', 2],
    ['EWR', 1],
    ['ZMA', 3],
    ['DCC', 78],
    ['EWR AND SATS/ZNY', [127]],
  ] as const)(
    '%j matches a whole element or a part split on / or a space',
    async (control_element, expected) => {
      const result = await run({ date: '2026-10-01', control_element, limit: 200 });
      if (typeof expected === 'number') expect(numbers(result)).toHaveLength(expected);
      else expect(numbers(result)).toEqual(expected);
    },
  );

  it('does not match PHL to PHLC/ZNY, and names the call without the filter', async () => {
    const result = await run({ date: '2026-10-01', control_element: 'PHL' });
    const data = structured(result);

    expect(data.advisories).toEqual([]);
    expect(data.totalCount).toBe(0);
    expect(data.appliedControlElement).toBe('PHL');
    expect(data.notice).toBe(
      'No advisory issued on 2026-10-01 (UTC) has control element PHL, out of 154 read. Call faa_delays_list_advisories without control_element to list them.',
    );
  });

  it('never matches a row that lists no control element', async () => {
    const unfiltered = structured(await run({ date: '2004-06-15', limit: 200 })).advisories;
    const bare = unfiltered
      .filter((advisory) => advisory.controlElement === undefined)
      .map((advisory) => advisory.number);
    expect(bare).toEqual([121, 25, 11]);

    for (const control_element of ['ATL', 'ZTL', 'MDW', 'ZAU', 'DCC', 'ROUTE']) {
      const matched = numbers(await run({ date: '2004-06-15', control_element, limit: 200 }));
      expect(matched.filter((n) => bare.includes(n as number))).toEqual([]);
    }
  });
});

describe('categories', () => {
  it('reads one category table from the NotAll index', async () => {
    const result = await run({ date: '2026-10-01', categories: 'gs', limit: 200 });
    const data = structured(result);

    expect(fetchedUrls()).toEqual([GROUND_STOP_URL]);
    expect(data.advisories).toHaveLength(33);
    expect(data.totalCount).toBe(33);
    expect(data.appliedCategories).toEqual(['ground_stop']);
    expect(contentText(result)).toContain('**Categories:** ground_stop');
  });

  it('reads a category set as one cached index, whatever its order and spelling', async () => {
    await run({ date: '2026-10-01', categories: ['route', 'gs'] });
    await run({ date: '2026-10-01', categories: 'ground stop, ROUTE' });

    expect(fetchedUrls()).toEqual([GROUND_STOP_ROUTE_URL]);
  });

  it('re-sorts the category-grouped rows of every category newest first', async () => {
    const result = await run({
      date: '2026-10-01',
      categories: ['other', 'route', 'ctop', 'afp', 'gdp', 'gs'],
      limit: 200,
    });

    expect(fetchedUrls()).toEqual([EVERY_BOX_URL]);
    expect(numbers(result)).toEqual(descending(154, 1));
  });

  it('names the call without categories when a category had no advisories that day', async () => {
    const result = await run({ date: '2026-10-01', categories: ['afp'] });
    const data = structured(result);

    expect(data.advisories).toEqual([]);
    expect(data.totalCount).toBe(0);
    expect(data.notice).toBe(
      'No ATCSCC advisories in airspace_flow_program were issued on 2026-10-01 (UTC). Call faa_delays_list_advisories without categories to list every advisory issued that day.',
    );
  });

  it('names the categories read when a control element matches none of their rows', async () => {
    const data = structured(
      await run({ date: '2026-10-01', categories: 'gs', control_element: 'PHL' }),
    );
    expect(data.notice).toBe(
      'No advisory in ground_stop issued on 2026-10-01 (UTC) has control element PHL, out of 33 read. Call faa_delays_list_advisories without control_element to list them.',
    );
  });
});

describe('other dates', () => {
  it('lists the 2004-06-15 index, compression advisories included, under the link date', async () => {
    const result = await run({ date: '2004-06-15', limit: 200 });
    const advisories = structured(result).advisories;

    expect(advisories).toHaveLength(160);
    expect(new Set(advisories.map((advisory) => advisory.date))).toEqual(new Set(['2004-06-15']));
    expect(
      advisories
        .filter((advisory) => String(advisory.subject).includes('COMPRESSION'))
        .map((advisory) => [advisory.number, advisory.controlElement, advisory.subject]),
    ).toEqual([
      [158, 'ATL/ZTL', 'CDM COMPRESSION'],
      [154, 'ATL/ZTL', 'CDM PROPOSED COMPRESSION'],
      [46, 'MDW/ZAU', 'CDM COMPRESSION'],
      [45, 'MDW/ZAU', 'CDM COMPRESSION'],
    ]);
    expect(contentText(result)).toContain('- **ADVZY 121** · control element not listed · ');
  });

  it('returns no advisories and a notice when the index lists none for the date', async () => {
    const result = await run({ date: '1999-06-15' });
    const data = structured(result);

    expect(result.isError).toBeFalsy();
    expect(data).toEqual({
      advisories: [],
      date: '1999-06-15',
      notice: 'The FAA advisories database lists no ATCSCC advisories issued on 1999-06-15 (UTC).',
      totalCount: 0,
    });
    expect(contentText(result)).toContain('No advisories on this page.');
    expect(contentText(result)).toContain(
      '> The FAA advisories database lists no ATCSCC advisories issued on 1999-06-15 (UTC).',
    );
  });
});

describe('skipped rows', () => {
  beforeEach(() => {
    services.dispose();
    const page = readFixture('advisory-index-2026-10-01.page').replace('&advn=153"', '"');
    setup({ [ALL_URL]: () => htmlResponse(page) });
  });

  it('counts an unreadable row in the one combined notice, beside the paging guidance', async () => {
    const data = structured(await run({ date: '2026-10-01' }));

    expect(data.totalCount).toBe(153);
    expect(data.advisories.map((advisory) => advisory.number)).not.toContain(153);
    expect(data).toMatchObject({ nextOffset: 50, truncated: true });
    expect(data.notice).toBe(
      '1 FAA advisory index row could not be read and was skipped. 103 more advisories match; call faa_delays_list_advisories again with offset 50 for the next page.',
    );
  });

  it('reports an unreadable row on a complete page too', async () => {
    const data = structured(await run({ date: '2026-10-01', limit: 200 }));
    expect(data).not.toHaveProperty('truncated');
    expect(data.notice).toBe('1 FAA advisory index row could not be read and was skipped.');
  });

  it('joins past-the-end and skipped-row segments', async () => {
    const data = structured(await run({ date: '2026-10-01', offset: 500 }));
    expect(data.notice).toBe(
      'offset 500 is past the last matching advisory (totalCount 153). Call faa_delays_list_advisories with an offset below 153, or 0 for the first page. 1 FAA advisory index row could not be read and was skipped.',
    );
  });
});

describe('declared service errors', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  const cases = [
    {
      code: JsonRpcErrorCode.ServiceUnavailable,
      label: 'HTTP 503',
      reason: 'advisory_service_unavailable',
      respond: () => new Response('down', { status: 503 }),
    },
    {
      code: JsonRpcErrorCode.ServiceUnavailable,
      label: 'the HTTP 200 error page',
      reason: 'advisory_service_unavailable',
      respond: () => htmlResponse(readFixture('advisory-index-error.page')),
    },
    {
      code: JsonRpcErrorCode.SerializationError,
      label: 'HTTP 404',
      reason: 'advisory_contract_changed',
      respond: () => new Response('gone', { status: 404 }),
    },
    {
      code: JsonRpcErrorCode.SerializationError,
      label: 'a caption with no readable row',
      reason: 'advisory_contract_changed',
      respond: () =>
        htmlResponse(indexPage('<tr><th class=header>NUMBER</th><th class=header>DATE</th></tr>')),
    },
    {
      code: JsonRpcErrorCode.RateLimited,
      label: 'HTTP 429 with a long Retry-After',
      reason: 'upstream_rate_limited',
      respond: () => new Response('slow', { headers: { 'retry-after': '300' }, status: 429 }),
    },
    {
      code: JsonRpcErrorCode.Timeout,
      label: 'a hung upstream',
      reason: 'retry_deadline_exceeded',
      respond: hangUntilAborted,
    },
  ];

  it.each(cases)('$label reaches the result as $reason', async ({ code, reason, respond }) => {
    services.dispose();
    setup({ [ALL_URL]: respond as never });

    const result = await withLadder(() => run({ date: '2026-10-01' }));

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(code);
    expect(error.data?.reason).toBe(reason);
    const declared = listAdvisories.errors?.find((entry) => entry.reason === reason);
    expect(declared?.recovery).toContain('faa_delays_list_advisories');
    expect(recoveryHint(error)).toBe(declared?.recovery);
    expect(contentText(result)).toContain(`reason ${reason}`);
  });

  it('exposes the server-built index url on advisory_contract_changed', async () => {
    services.dispose();
    setup({ [GROUND_STOP_URL]: () => new Response('gone', { status: 404 }) });

    const result = await withLadder(() => run({ date: '2026-10-01', categories: 'gs' }));

    expect(errorOf(result).data?.url).toBe(GROUND_STOP_URL);
  });

  it('carries pacer_shed with retryAfter', async () => {
    vi.spyOn(getAdvisoryService(), 'listAdvisories').mockRejectedValue(
      rateLimited('queue full', { reason: 'pacer_shed', retryAfter: 6 }),
    );

    const result = await run({ date: '2026-10-01' });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'pacer_shed', retryAfter: 6 },
    });
    expect(recoveryHint(errorOf(result))).toContain('call faa_delays_list_advisories again');
  });

  it('reports a cancelled caller as RequestCancelled', async () => {
    vi.useRealTimers();
    services.dispose();
    setup({ [ALL_URL]: hangUntilAborted as never });
    const controller = new AbortController();

    const pending = runToolContract(
      listAdvisories,
      { date: '2026-10-01' },
      { context: { signal: controller.signal } },
    );
    controller.abort(new Error('client cancelled'));

    expect(errorOf(await pending).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });
});

describe('format', () => {
  it('carries the same page on both surfaces', async () => {
    const result = await run({ date: '2026-10-01', limit: 3 });

    expect(result.structuredContent).toEqual({
      advisories: [
        {
          controlElement: 'PHLC/ZNY',
          date: '2026-10-01',
          number: 154,
          sentAt: '2026-10-01T22:42:00Z',
          subject: 'EWR AND SATELLITE AIRPORTS ARRIVAL DELAYS',
        },
        {
          controlElement: 'BOS/ZBW',
          date: '2026-10-01',
          number: 153,
          sentAt: '2026-10-01T22:30:00Z',
          subject: 'CDM GROUND DELAY PROGRAM',
        },
        {
          controlElement: 'DCC',
          date: '2026-10-01',
          details: [
            'NAME: IAH_DOOBI_NORTH_PARTIAL',
            'CONSTRAINED AREA: ZHU',
            'VALID: ETD 011830 TO 020000',
          ],
          number: 152,
          sentAt: '2026-10-01T22:27:00Z',
          subject: 'ROUTE RQD /FL',
        },
      ],
      cap: 3,
      date: '2026-10-01',
      nextOffset: 3,
      notice:
        '151 more advisories match; call faa_delays_list_advisories again with offset 3 for the next page.',
      shown: 3,
      totalCount: 154,
      truncated: true,
    });
    expect(result.content[0]).toEqual({
      type: 'text',
      text: [
        '## ATCSCC advisories · 2026-10-01',
        '',
        '- **ADVZY 154** · PHLC/ZNY · EWR AND SATELLITE AIRPORTS ARRIVAL DELAYS · sent 2026-10-01T22:42:00Z',
        '- **ADVZY 153** · BOS/ZBW · CDM GROUND DELAY PROGRAM · sent 2026-10-01T22:30:00Z',
        '- **ADVZY 152** · DCC · ROUTE RQD /FL · sent 2026-10-01T22:27:00Z',
        '  - Details: NAME: IAH_DOOBI_NORTH_PARTIAL · CONSTRAINED AREA: ZHU · VALID: ETD 011830 TO 020000',
        '',
        '**Next offset:** 3',
      ].join('\n'),
    });
    const text = contentText(result);
    expect(text).toContain('**154 total**');
    expect(text).toContain(
      '> 151 more advisories match; call faa_delays_list_advisories again with offset 3 for the next page.',
    );
  });

  it('names a missing control element, leaves out other missing fields, and shows a row date that differs', async () => {
    services.dispose();
    setup({
      [ALL_URL]: () =>
        htmlResponse(
          indexPage(
            indexRow('adv_date=10012026&advn=7', '', '', '') +
              indexRow(
                'adv_date=09302026&advn=999',
                'SEA/ZSE',
                'CDM GROUND STOP',
                '09/30/26 23:59',
              ),
          ),
        ),
    });

    const result = await run({ date: '2026-10-01' });

    expect(structured(result).advisories).toEqual([
      {
        controlElement: 'SEA/ZSE',
        date: '2026-09-30',
        number: 999,
        sentAt: '2026-09-30T23:59:00Z',
        subject: 'CDM GROUND STOP',
      },
      { date: '2026-10-01', number: 7 },
    ]);
    expect(result.content[0]).toMatchObject({
      text: [
        '## ATCSCC advisories · 2026-10-01',
        '',
        '- **ADVZY 999** · 2026-09-30 · SEA/ZSE · CDM GROUND STOP · sent 2026-09-30T23:59:00Z',
        '- **ADVZY 7** · control element not listed',
      ].join('\n'),
    });
  });

  it('renders link, HTML, and block syntax in FAA text as inert text, keeping it verbatim in structuredContent', async () => {
    services.dispose();
    setup({
      [ALL_URL]: () =>
        htmlResponse(
          indexPage(
            indexRow(
              'adv_date=10012026&advn=5',
              'ORD/ZAU',
              '[click](https://e.test) &lt;b&gt;bold&lt;/b&gt;<BR>```js<BR># heading',
              '10/01/26 12:00',
            ),
          ),
        ),
    });

    const result = await run({ date: '2026-10-01' });
    const [advisory] = structured(result).advisories;

    expect(advisory).toMatchObject({
      details: ['```js', '# heading'],
      subject: '[click](https://e.test) <b>bold</b>',
    });
    const lines = (result.content[0] as { text: string }).text.split('\n');
    expect(lines[2]).toBe(
      '- **ADVZY 5** · ORD/ZAU · \\[click\\](https://e.test) \\<b>bold\\</b> · sent 2026-10-01T12:00:00Z',
    );
    expect(lines[3]).toBe('  - Details: \\`\\`\\`js · \\# heading');
  });
});
