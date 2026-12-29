/**
 * @fileoverview Tests for faa_delays_get_operations_plan: planned-item parsing, the announcements
 * degrade path, empty and partial plans, notices, declared feed errors, and format() fidelity and
 * sanitizing.
 * @module tests/mcp-server/tools/get-operations-plan.tool.test
 */

import { JsonRpcErrorCode, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAdvisory } from '@/mcp-server/tools/definitions/get-advisory.tool.js';
import { getOperationsPlan } from '@/mcp-server/tools/definitions/get-operations-plan.tool.js';
import { getAdvisoryService } from '@/services/advisory/advisory-service.js';
import { getNasStatusService } from '@/services/nas-status/nas-status-service.js';
import {
  advisoryUrl,
  callsTo,
  contentText,
  createClock,
  errorOf,
  type FeedName,
  type FeedOverride,
  feedRoutes,
  htmlResponse,
  installServices,
  jsonResponse,
  type Responder,
  readFixture,
  recoveryHint,
} from '../../helpers/faa-fakes.js';
import { FEED_FAILURES, withLadder } from '../../helpers/feed-failures.js';

type Overrides = Partial<Record<FeedName, FeedOverride | Responder>>;

let services: { dispose: () => void };

const historicalAdvisory = advisoryUrl(3, '11042026');
const historicalPlan = {
  link: historicalAdvisory,
  terminalPlanned: [{ event: 'UNTIL 0500\t-MEM GROUND STOP PROBABLE' }],
  enRoutePlanned: [],
};
const historicalItem = {
  airports: ['MEM'],
  likelihood: 'probable',
  text: 'UNTIL 0500 MEM GROUND STOP PROBABLE',
  timeQualifier: 'until',
  timeUtc: '0500',
};
const signedAdvisory = () =>
  htmlResponse(
    '<PRE>UNTIL 0500 -MEM GROUND STOP PROBABLE\n040025-041000\n26/11/04 00:25  DCCOPS</PRE>',
  );

function setup(
  overrides: Overrides = {},
  respond: Responder = signedAdvisory,
  clock = createClock(),
) {
  const fixture = readFixture('advisory-ops-plan.page');
  const harness = createFetchMock([
    ...feedRoutes(overrides),
    { match: advisoryUrl(82, '09292026'), respond: () => htmlResponse(fixture) },
    {
      match: advisoryUrl(5, '09302026'),
      respond: () => htmlResponse(fixture.replace('26/09/29 23:53', '26/09/30 23:53')),
    },
    { match: historicalAdvisory, respond },
  ]);
  services = installServices({ fetch: harness.fetch, now: clock.now });
  return harness;
}

const run = () => runToolContract(getOperationsPlan, {});

interface Structured {
  advisory?: { date: string; number: number; url: string };
  announcements?: { text: string }[];
  enRoutePlanned: { likelihood?: string; text: string; timeQualifier?: string; timeUtc?: string }[];
  fetchedAt: string;
  notice?: string;
  sentAt?: string;
  terminalPlanned: {
    airports?: string[];
    likelihood?: string;
    text: string;
    timeQualifier?: string;
    timeUtc?: string;
  }[];
}
const structured = (result: Awaited<ReturnType<typeof run>>) =>
  result.structuredContent as unknown as Structured;

const commonmark = new MarkdownIt('commonmark');

function quotedText(tokens: ReturnType<typeof commonmark.parse>, prefix: string): string {
  const index = tokens.findIndex(
    (token) => token.type === 'inline' && token.content.startsWith(prefix),
  );
  expect(tokens.slice(index - 2, index + 3).map((token) => token.type)).toEqual([
    'blockquote_open',
    'paragraph_open',
    'inline',
    'paragraph_close',
    'blockquote_close',
  ]);
  return (tokens[index]?.children ?? [])
    .map((child) => {
      expect(['text', 'hardbreak']).toContain(child.type);
      return child.type === 'hardbreak' ? '\n' : child.content;
    })
    .join('');
}

beforeEach(() => setup());
afterEach(() => {
  services.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('plan', () => {
  it('rejects a non-object argument before starting FAA requests', async () => {
    services.dispose();
    const harness = setup();

    const result = await runToolContract(getOperationsPlan, 'invalid' as never);

    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(harness.calls).toHaveLength(0);
  });

  it('keeps a published UNTIL item even after its stated UTC clock time', async () => {
    services.dispose();
    setup(
      { 'operations-plan': historicalPlan },
      signedAdvisory,
      createClock('2026-11-04T08:54:00Z'),
    );

    const result = await run();

    expect(structured(result).terminalPlanned).toEqual([historicalItem]);
    expect(contentText(result)).toContain('1. until 0500 UTC · probable · airports: MEM');
  });
  it('discloses malformed planned sections without calling them empty or complete', async () => {
    services.dispose();
    setup({
      'operations-plan': { terminalPlanned: 'AFTER 1500 BOS GDP EXPECTED', enRoutePlanned: [] },
    });
    const result = await run();
    for (const text of [structured(result).notice, contentText(result)]) {
      expect(text).toContain('operations-plan.terminalPlanned');
      expect(text).toContain('unknown, not confirmed empty');
      expect(text).not.toContain('lists no planned programs');
      expect(text).not.toContain('above is complete');
    }
  });
  it('reads planned items with qualifier, UTC time, and stated likelihood', async () => {
    const data = structured(await run());

    expect(data.terminalPlanned).toEqual([
      {
        airports: ['DCA'],
        likelihood: 'possible',
        text: 'AFTER 1100 DCA GROUND STOP/DELAY PROGRAM POSSIBLE',
        timeQualifier: 'after',
        timeUtc: '1100',
      },
      {
        airports: ['BOS'],
        likelihood: 'expected',
        text: 'AFTER 1600 BOS GROUND STOP/DELAY PROGRAM EXPECTED',
        timeQualifier: 'after',
        timeUtc: '1600',
      },
      {
        airports: ['MIA', 'FLL'],
        likelihood: 'probable',
        text: 'AFTER 1800 MIA/FLL GROUND STOP PROBABLE',
        timeQualifier: 'after',
        timeUtc: '1800',
      },
    ]);
    expect(data.enRoutePlanned).toHaveLength(2);
    expect(data.enRoutePlanned[1]?.text).toBe('AFTER 1700 DEN CDRS/SWAP/ARRIVAL ROUTES POSSIBLE');
    expect(data.advisory).toEqual({
      date: '2026-09-29',
      number: 82,
      url: 'https://www.fly.faa.gov/adv/adv_otherdis?advn=82&adv_date=09292026',
    });
    expect(data.fetchedAt).toBe('2026-09-30T02:00:00.000Z');
  });

  it('names the airports of each terminal item, leaving the field out when none resolve', async () => {
    services.dispose();
    setup({
      'operations-plan': {
        enRoutePlanned: [],
        link: 'https://x.test/?advn=3&adv_date=11042026',
        terminalPlanned: [
          { event: 'AFTER 1600\t-SEA/BFI GROUND STOP/DELAY PROGRAM POSSIBLE', time: '' },
          { event: 'AFTER 1600\t-NEW YORK METROS GROUND STOP POSSIBLE', time: '' },
          { event: 'AFTER 1700\t-ZNY GROUND STOP' },
        ],
      },
    });

    const result = await run();
    const items = structured(result).terminalPlanned;

    expect(result.isError).toBeFalsy();
    expect(items[0]?.airports).toEqual(['SEA', 'BFI']);
    expect(items[1]).not.toHaveProperty('airports');
    expect(items[2]).toEqual({
      text: 'AFTER 1700 ZNY GROUND STOP',
      timeQualifier: 'after',
      timeUtc: '1700',
    });
    const lines = contentText(result).split('\n');
    expect(lines).toContain('1. after 1600 UTC · possible · airports: SEA, BFI');
    expect(lines).toContain('2. after 1600 UTC · possible');
    expect(lines).toContain('3. after 1700 UTC');
  });

  it('keeps en-route items to text, time, and likelihood', async () => {
    services.dispose();
    setup({
      'operations-plan': {
        enRoutePlanned: [{ event: 'AFTER 1500\t-DEN GROUND STOP POSSIBLE', time: '' }],
        link: 'https://x.test/?advn=3&adv_date=11042026',
        terminalPlanned: [],
      },
    });

    const result = await run();

    expect(structured(result).enRoutePlanned).toEqual([
      {
        likelihood: 'possible',
        text: 'AFTER 1500 DEN GROUND STOP POSSIBLE',
        timeQualifier: 'after',
        timeUtc: '1500',
      },
    ]);
    expect(contentText(result).split('\n')).toContain('1. after 1500 UTC · possible');
  });

  it('declares airports on terminal items only', () => {
    const { enRoutePlanned, terminalPlanned } = getOperationsPlan.output.shape;

    expect(terminalPlanned.element.shape.airports.description).toContain('NASR');
    expect(enRoutePlanned.element.shape).not.toHaveProperty('airports');
  });

  it('carries the announcements list', async () => {
    expect(structured(await run()).announcements).toEqual([
      { text: 'NEXT PLANNING WEBINAR 1115Z' },
    ]);
  });

  it('returns an empty announcements array, not an absent one, when there are none', async () => {
    services.dispose();
    setup({ 'miscellaneous-info': [] });

    const data = structured(await run());

    expect(data.announcements).toEqual([]);
    expect(data.notice).not.toContain('ATCSCC announcements');
  });

  it('is quiet when the plan is complete', async () => {
    services.dispose();
    setup({ 'operations-plan': historicalPlan }, () =>
      htmlResponse(
        '<PRE>EVENT TIME: 04/0100 - AND LATER\nTERMINAL CONSTRAINTS:\nNONE\nEN ROUTE CONSTRAINTS:\nNONE\nRUNWAY/EQUIPMENT/POSSIBLE SYSTEM IMPACT REPORTS(SIRs):\nNONE\nAIRSPACE FLOW PROGRAM(S) PLANNED:\nNONE\n040025-041000\n26/11/04 00:25 DCCOPS</PRE>',
      ),
    );

    const result = await run();
    expect(structured(result).notice).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      terminalConstraints: [],
      enRouteConstraints: [],
      runwayEquipmentReports: [],
    });
    for (const title of [
      'Terminal constraints',
      'En-route constraints',
      'Runway/equipment reports',
    ]) {
      expect(contentText(result)).toContain(`## ${title} (0)\n\nNone.`);
    }
  });

  it('notes an empty plan on the zero-result page', async () => {
    services.dispose();
    setup({
      'operations-plan': {
        enRoutePlanned: [],
        link: 'https://x.test/?advn=5&adv_date=09302026',
        terminalPlanned: [],
      },
      'miscellaneous-info': [],
    });

    const result = await run();
    const data = structured(result);

    expect(result.isError).toBeFalsy();
    expect(data.terminalPlanned).toEqual([]);
    expect(data.enRoutePlanned).toEqual([]);
    expect(data.notice).toContain(
      'The NAS Status feed lists no terminal or en-route planned programs.',
    );
    expect(data.notice).toContain('no readable planned Airspace Flow Program section.');
    expect(data.notice).not.toContain('The operations plan lists no planned programs');
    expect(contentText(result)).toContain('## Terminal planned (0)');
    expect(contentText(result)).toContain('None listed.');
  });

  it('notes a missing advisory link', async () => {
    services.dispose();
    const harness = setup({
      'operations-plan': {
        enRoutePlanned: [],
        terminalPlanned: [{ event: 'AFTER 1100\t-DCA GS POSSIBLE' }],
      },
    });

    const result = await run();

    expect(structured(result).advisory).toBeUndefined();
    expect(structured(result)).not.toHaveProperty('sentAt');
    expect(structured(result)).not.toHaveProperty('airspaceFlowProgramsPlanned');
    expect(structured(result).notice).toContain('The feed carried no advisory link for this plan');
    for (const field of [
      'terminalConstraints',
      'enRouteConstraints',
      'runwayEquipmentReports',
      'eventTime',
      'eventStart',
    ]) {
      expect(result.structuredContent).not.toHaveProperty(field);
    }
    for (const text of [structured(result).notice, contentText(result)]) {
      expect(text).toContain(
        'send time, event window, terminal and en-route constraints, runway/equipment reports and planned Airspace Flow Programs',
      );
    }
    expect(contentText(result)).toContain('**Plan advisory:** none linked');
    expect(
      harness.calls.every(({ request }) => new URL(request.url).host === 'nasstatus.faa.gov'),
    ).toBe(true);
  });

  it('counts skipped plan and announcement rows together', async () => {
    services.dispose();
    setup({
      'miscellaneous-info': [{ event: 'A' }, { junk: true }],
      'operations-plan': {
        enRoutePlanned: [],
        link: 'https://x.test/?advn=5&adv_date=09302026',
        terminalPlanned: [{ event: 'AFTER 1100\t-DCA GS POSSIBLE' }, { time: '1200' }],
      },
    });

    expect(structured(await run()).notice).toContain(
      '2 FAA feed rows could not be read and were skipped.',
    );
  });

  it('reports one skipped row in the singular', async () => {
    services.dispose();
    setup({ 'miscellaneous-info': [{ event: 'A' }, { junk: true }] });

    expect(structured(await run()).notice).toContain(
      '1 FAA feed row could not be read and was skipped.',
    );
  });

  it('leaves an undated timeUtc undated even with a plan event window', () => {
    const description = getOperationsPlan.output.shape.terminalPlanned.element.shape.timeUtc
      .description as string;

    expect(description).toContain('Without timeDate the day is unknown');
    expect(description).not.toContain('covers the UTC day of its advisory');
  });

  it('renders separate qualified clocks for terminal and en-route programs', async () => {
    services.dispose();
    setup({
      'operations-plan': {
        terminalPlanned: [{ time: 'UNTIL 0000', event: '-SEA GROUND STOP PROBABLE' }],
        enRoutePlanned: [{ time: 'AFTER 0200', event: '-GA TO BCT AREA ROUTES EXPECTED' }],
      },
    });
    const result = await run();
    expect(structured(result).terminalPlanned).toEqual([
      {
        airports: ['SEA'],
        likelihood: 'probable',
        text: 'SEA GROUND STOP PROBABLE',
        timeQualifier: 'until',
        timeUtc: '0000',
      },
    ]);
    expect(structured(result).enRoutePlanned).toEqual([
      {
        likelihood: 'expected',
        text: 'GA TO BCT AREA ROUTES EXPECTED',
        timeQualifier: 'after',
        timeUtc: '0200',
      },
    ]);
    const text = contentText(result);
    expect(text).toContain('until 0000 UTC · probable · airports: SEA');
    expect(text).toContain('after 0200 UTC · expected');
    expect(text).toContain('GA TO BCT AREA ROUTES EXPECTED');
  });

  it('keeps an item that states no time or likelihood', async () => {
    services.dispose();
    setup({
      'operations-plan': {
        enRoutePlanned: [{ event: 'GULF ROUTE CLOSURES WERE EXTENDED', time: '' }],
        link: 'https://x.test/?advn=5&adv_date=09302026',
        terminalPlanned: [],
      },
    });

    const result = await run();

    expect(structured(result).enRoutePlanned).toEqual([
      { text: 'GULF ROUTE CLOSURES WERE EXTENDED' },
    ]);
    expect(contentText(result)).toContain('no time or likelihood stated');
  });
});

describe('plan advisory send time', () => {
  it('preserves an undated clock preceding the event window and the advisory signature', async () => {
    services.dispose();
    setup({ 'operations-plan': historicalPlan }, () =>
      htmlResponse(
        '<PRE>EVENT TIME: 04/1300 - AND LATER\n040025-041000\n26/11/04 00:25 DCCOPS</PRE>',
      ),
    );
    const result = await run();
    expect(structured(result).terminalPlanned).toEqual([historicalItem]);
    expect(structured(result).sentAt).toBe('2026-11-04T00:25:00Z');
    expect(contentText(result)).toContain('1. until 0500 UTC · probable · airports: MEM');
  });

  it('returns a readable signature for an archived plan layout with no AFP heading', async () => {
    const result = await run();

    expect(readFixture('advisory-ops-plan.page')).not.toContain('AIRSPACE FLOW PROGRAM');
    expect(structured(result).sentAt).toBe('2026-09-29T23:53:00Z');
    expect(contentText(result)).toContain('sent 2026-09-29T23:53:00Z');
  });

  it('returns the signature on both surfaces and reuses the full advisory cache', async () => {
    services.dispose();
    const harness = setup({ 'operations-plan': historicalPlan });

    const result = await run();

    expect(structured(result).sentAt).toBe('2026-11-04T00:25:00Z');
    expect(structured(result).terminalPlanned).toEqual([historicalItem]);
    expect(contentText(result)).toContain('sent 2026-11-04T00:25:00Z');
    const advisory = await runToolContract(getAdvisory, {
      advisory_number: 3,
      date: '2026-11-04',
    });
    expect(advisory.structuredContent).toMatchObject({ sentAt: '2026-11-04T00:25:00Z' });
    expect(callsTo(harness, historicalAdvisory)).toBe(1);
  });

  it.each([
    ['a page miss', () => htmlResponse(readFixture('advisory-miss.page')), 'has no page'],
    [
      'an absent signature',
      () => htmlResponse('<PRE>Plan text</PRE>'),
      'has no readable signature',
    ],
    [
      'an invalid signature',
      () => htmlResponse('<PRE>Plan text\n26/11/04 24:25</PRE>'),
      'has no readable signature',
    ],
    ['an unavailable service', () => new Response('down', { status: 503 }), 'could not be read'],
    ['a placeholder page', () => htmlResponse('<PRE>No message.</PRE>'), 'could not be read'],
    ['a changed path', () => new Response('gone', { status: 404 }), 'could not be read'],
  ])('keeps the plan and announcements with %s', async (_label, respond, notice) => {
    vi.useFakeTimers();
    services.dispose();
    setup({ 'operations-plan': historicalPlan }, respond);

    const result = await withLadder(run);
    const data = structured(result);

    expect(result.isError).toBeFalsy();
    expect(data).not.toHaveProperty('sentAt');
    expect(data).not.toHaveProperty('airspaceFlowProgramsPlanned');
    expect(data.advisory).toEqual({ number: 3, date: '2026-11-04', url: historicalAdvisory });
    expect(data.terminalPlanned).toEqual([historicalItem]);
    expect(data.announcements).toEqual([{ text: 'NEXT PLANNING WEBINAR 1115Z' }]);
    expect(data.notice).toContain('Plan send time');
    expect(data.notice).toMatch(/planned Airspace Flow Program(?:s| section)/);
    expect(data.notice).toContain('ADVZY 3 (2026-11-04)');
    expect(data.notice).toContain(notice);
    expect(contentText(result)).toContain(notice);
    for (const field of [
      'eventTime',
      'eventStart',
      'terminalConstraints',
      'enRouteConstraints',
      'runwayEquipmentReports',
    ]) {
      expect(data).not.toHaveProperty(field);
    }
    for (const message of [data.notice, contentText(result)]) {
      expect(message).toMatch(/event window|EVENT TIME/);
      expect(message).toMatch(/terminal (?:and en-route )?constraints/);
      expect(message).toContain('runway/equipment reports');
    }
    if (notice === 'could not be read') {
      expect(contentText(result)).toContain('faa_delays_get_advisory');
    }
  });

  it('starts the advisory lookup while announcements are pending', async () => {
    services.dispose();
    vi.useFakeTimers();
    const announcements = Promise.withResolvers<Response>();
    const harness = setup({
      'operations-plan': historicalPlan,
      'miscellaneous-info': () => announcements.promise,
    });
    const pending = run();
    await vi.advanceTimersByTimeAsync(0);
    const advisoryCallsBeforeAnnouncements = callsTo(harness, historicalAdvisory);
    announcements.resolve(jsonResponse([]));

    const result = await pending;

    expect(advisoryCallsBeforeAnnouncements).toBe(1);
    expect(structured(result)).toMatchObject({ sentAt: '2026-11-04T00:25:00Z', announcements: [] });
  });

  it('propagates unexpected advisory errors', async () => {
    vi.spyOn(getAdvisoryService(), 'getAdvisory').mockRejectedValue(
      new TypeError('unexpected advisory error'),
    );

    expect(errorOf(await run()).code).toBe(JsonRpcErrorCode.InternalError);
  });

  it('propagates caller cancellation while waiting for the advisory read', async () => {
    services.dispose();
    const started = Promise.withResolvers<void>();
    const page = Promise.withResolvers<Response>();
    const harness = setup({ 'operations-plan': historicalPlan }, () => {
      started.resolve();
      return page.promise;
    });
    const controller = new AbortController();
    const pending = runToolContract(
      getOperationsPlan,
      {},
      { context: { signal: controller.signal } },
    );
    await started.promise;
    controller.abort(new Error('client cancelled'));

    const result = await pending;
    page.resolve(signedAdvisory());
    const later = await run();

    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(contentText(result)).toContain('client cancelled');
    expect(structured(later).sentAt).toBe('2026-11-04T00:25:00Z');
    expect(callsTo(harness, historicalAdvisory)).toBe(1);
  });
});

describe('plan event window and constraint sections', () => {
  it('recognizes parenthesized headings and leaves lines in their published section', async () => {
    services.dispose();
    setup({ 'operations-plan': historicalPlan }, () =>
      htmlResponse(
        '<PRE>TERMINAL CONSTRAINT(S):\nATL -TSRA\n\nBOS - RWY 14/32 CLOSED\nEN ROUTE CONSTRAINT(S):\nZMA - WIND\n1. ROUTES\nUNTIL 0430 -EWR WIND\nNEXT PLANNING TELCON: 0115Z</PRE>',
      ),
    );
    const result = await run();
    expect(result.structuredContent).toMatchObject({
      terminalConstraints: ['ATL -TSRA', 'BOS - RWY 14/32 CLOSED'],
      enRouteConstraints: ['ZMA - WIND'],
    });
    expect(result.structuredContent).not.toHaveProperty('runwayEquipmentReports');
    expect(contentText(result)).toContain('BOS - RWY 14/32 CLOSED');
    expect(contentText(result)).not.toContain('EWR WIND');
  });

  it('dates the printed window across a month boundary without a signature or an extra request', async () => {
    services.dispose();
    const harness = setup({ 'operations-plan': historicalPlan }, () =>
      htmlResponse(
        '<PRE>EVENT TIME: 31/2359 - AND LATER\r\nTERMINAL CONSTRAINTS:\r\nDTW - RA/SN\r\nSLC - SN\r\nTERMINAL ACTIVE:\r\nUNTIL 0259 -SAN GDP\r\nEN ROUTE CONSTRAINTS:\r\nNAS - HIGH SNOWBIRD VOLUME\r\nEN ROUTE ACTIVE:\r\nNONE\r\nRUNWAY/EQUIPMENT/POSSIBLE SYSTEM IMPACT REPORTS(SIRs):\r\nHOU - RWY 04/22 CLOSED UNTIL 12/31/26 0359Z\r\n\t[continued](url)  \r\nNEXT PLANNING WEBINAR: 1215Z</PRE>',
      ),
    );
    const result = await run();
    expect(callsTo(harness, historicalAdvisory)).toBe(1);
    expect(result.structuredContent).toMatchObject({
      eventTime: '31/2359 - AND LATER',
      eventStart: '2026-10-31T23:59:00Z',
      terminalConstraints: ['DTW - RA/SN', 'SLC - SN'],
      enRouteConstraints: ['NAS - HIGH SNOWBIRD VOLUME'],
      runwayEquipmentReports: [
        'HOU - RWY 04/22 CLOSED UNTIL 12/31/26 0359Z',
        '\t[continued](url)  ',
      ],
    });
    expect(result.structuredContent).not.toHaveProperty('sentAt');
    expect(structured(result).notice).toContain('has no readable signature');
    const text = contentText(result);
    expect(text).toContain('31/2359 - AND LATER');
    expect(text).toContain('2026-10-31T23:59:00Z');
    expect(
      commonmark
        .parse(text, {})
        .filter((token) => token.type === 'fence')
        .map((token) => token.content),
    ).toEqual([
      'DTW - RA/SN\nSLC - SN\n',
      'NAS - HIGH SNOWBIRD VOLUME\n',
      'HOU - RWY 04/22 CLOSED UNTIL 12/31/26 0359Z\n\t[continued](url)  \n',
    ]);
  });

  it('keeps the 2004 ENROUTE continuation and stops at the numbered routes heading', async () => {
    services.dispose();
    setup({ 'operations-plan': historicalPlan }, () =>
      htmlResponse(readFixture('advisory-ops-plan-2004.page')),
    );
    const result = await run();
    expect(result.structuredContent).toMatchObject({
      enRouteConstraints: [
        'ZNY/ZDC/ZJX/ZMA/ZOB/ZID/ZTL/ZME/ZFW/ZHU/ZMP/ZDV/ZAB-TSTMS',
        'ZJX/ZMA-MILITARY ACTIVITY CLOSES AR6 TO TPA/MCO UNTIL',
        '        06/22/04. SEE NOTAMS.',
      ],
    });
    expect(result.structuredContent).not.toHaveProperty('eventTime');
    expect(result.structuredContent).not.toHaveProperty('eventStart');
    expect(structured(result).notice).toContain('EVENT TIME');
    expect(contentText(result)).not.toContain('1. ROUTES');
  });

  it.each(['00/0000', '32/0000', '04/2400', '04/0160', '04/12345', 'TBD'])(
    'keeps %s as printed and omits only the unreadable fields',
    async (value) => {
      services.dispose();
      setup({ 'operations-plan': historicalPlan }, () =>
        htmlResponse(
          `<PRE>EVENT TIME: ${value}\nTERMINAL CONSTRAINT(S):\nNONE\nDTW - SN\nEN ROUTE CONSTRAINT(S):\n\nRUNWAY/EQUIPMENT/SYSTEM IMPACT REPORTS (SIRs):\nBOS - RWY CLOSED\n040025-041000\n26/11/04 00:25 DCCOPS</PRE>`,
        ),
      );
      const result = await run();
      expect(result.structuredContent).toMatchObject({
        eventTime: value,
        runwayEquipmentReports: ['BOS - RWY CLOSED'],
        sentAt: '2026-11-04T00:25:00Z',
      });
      expect(contentText(result)).toContain(value);
      for (const field of ['eventStart', 'terminalConstraints', 'enRouteConstraints']) {
        expect(result.structuredContent).not.toHaveProperty(field);
      }
      for (const text of [structured(result).notice, contentText(result)]) {
        expect(text).toContain('event start');
        expect(text).toContain('terminal constraints');
        expect(text).toContain('en-route constraints');
      }
    },
  );
});

describe('planned Airspace Flow Programs', () => {
  const publishedLines = [
    'AFTER 1100\t-FCAJXX/FCAMAX AFPS POSSIBLE',
    'AFTER 1600\t-FCAPVX AFP POSSIBLE',
    'AFTER 1800\t-FCAMMSD AFP EXPECTED',
    'AFTER 1800\t-FCAMMSL AFP EXPECTED',
  ];
  const archiveUrl = advisoryUrl(1, '11282026');
  const advisoryWith = (text: string) => () => htmlResponse(`<PRE>${text}</PRE>`);
  const plannedTitle = 'AIRSPACE FLOW PROGRAM(S) PLANNED:';

  it('keeps the archived lines in order with tabs, dashes, and one shared advisory read', async () => {
    services.dispose();
    const fixture = readFixture('advisory-ops-plan-2026-11-28-afp.page');
    const harness = createFetchMock([
      ...feedRoutes({
        'operations-plan': { link: archiveUrl, terminalPlanned: [], enRoutePlanned: [] },
      }),
      { match: archiveUrl, respond: () => htmlResponse(fixture) },
    ]);
    services = installServices({ fetch: harness.fetch, now: createClock().now });
    const result = await run();

    expect(result.structuredContent).toMatchObject({
      airspaceFlowProgramsPlanned: publishedLines,
      sentAt: '2026-11-28T00:31:00Z',
      terminalPlanned: [],
      enRoutePlanned: [],
      announcements: [{ text: 'NEXT PLANNING WEBINAR 1115Z' }],
    });
    const tokens = commonmark.parse(contentText(result), {});
    expect(tokens.find((token) => token.type === 'fence')?.content).toBe(
      `${publishedLines.join('\n')}\n`,
    );
    expect(contentText(result)).not.toContain('no planned programs');
    await runToolContract(getAdvisory, { advisory_number: 1, date: '2026-11-28' });
    expect(callsTo(harness, archiveUrl)).toBe(1);
  });

  it.each([
    ['a neighboring heading with no blank separator', 'PLANNED LAUNCH/REENTRY:\nPRIMARY: 1200Z'],
    ['the advisory footer', '040025-041000\n26/11/04 00:25 DCCOPS'],
    ['the signature alone', '26/11/04 00:25 DCCOPS'],
  ])('stops at %s and recognizes a plural heading', async (_label, following) => {
    services.dispose();
    setup(
      { 'operations-plan': historicalPlan },
      advisoryWith(`  airspace flow programs planned : \r\n${publishedLines[0]}\r\n${following}`),
    );

    const result = await run();
    expect(result.structuredContent).toMatchObject({
      airspaceFlowProgramsPlanned: [publishedLines[0]],
    });
  });

  it('reports an explicit NONE even without a signature', async () => {
    services.dispose();
    setup({ 'operations-plan': historicalPlan }, advisoryWith(`${plannedTitle}\r\n NONE \r\n`));

    const result = await run();
    expect(result.structuredContent).toMatchObject({ airspaceFlowProgramsPlanned: [] });
    expect(result.structuredContent).not.toHaveProperty('sentAt');
    expect(contentText(result)).toContain('## Airspace flow programs planned (0)');
    expect(contentText(result)).toContain('None.');
  });

  it.each([
    ['an absent section', 'AIRSPACE FLOW PROGRAM(S) ACTIVE:\nNONE'],
    ['an empty section', `${plannedTitle}\n\nPLANNED LAUNCH/REENTRY:\nNONE`],
    ['an ambiguous NONE', `${plannedTitle}\nNONE\n${publishedLines[0]}`],
    ['a long malformed heading', `AIRSPACE FLOW PROGRAM(S) PLANNED${' '.repeat(160_000)}X\nNONE`],
  ])('discloses unavailable AFPs with %s and keeps the plan signature', async (_label, section) => {
    services.dispose();
    setup(
      { 'operations-plan': historicalPlan },
      advisoryWith(`${section}\n040025-041000\n26/11/04 00:25 DCCOPS`),
    );

    const result = await run();
    expect(result.structuredContent).not.toHaveProperty('airspaceFlowProgramsPlanned');
    expect(result.structuredContent).toMatchObject({
      sentAt: '2026-11-04T00:25:00Z',
      terminalPlanned: [historicalItem],
    });
    expect(structured(result).notice).toContain('planned Airspace Flow Program section');
    expect(contentText(result)).toContain('planned Airspace Flow Program section');
  });
});

describe('announcements degrade path', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it.each([
    ['an outage', () => new Response('down', { status: 503 })],
    ['a moved path', () => new Response('gone', { status: 404 })],
  ])('omits announcements with a notice on %s', async (_label, respond) => {
    services.dispose();
    setup({ 'miscellaneous-info': respond });

    const result = await withLadder(() => run());
    const data = structured(result);

    expect(result.isError).toBeFalsy();
    expect(data).not.toHaveProperty('announcements');
    expect(data.sentAt).toBe('2026-09-29T23:53:00Z');
    expect(data.terminalPlanned).toHaveLength(3);
    expect(data.notice).toContain(
      'ATCSCC announcements are omitted because that FAA list could not be read.',
    );
    expect(contentText(result)).toContain('Not available: that FAA list could not be read.');
  });

  it('rejects an already-cancelled caller even when the plan is cached', async () => {
    const controller = new AbortController();
    await getNasStatusService().getOperationsPlan(createMockContext());
    controller.abort(new Error('client cancelled'));

    const result = await runToolContract(
      getOperationsPlan,
      {},
      { context: { signal: controller.signal } },
    );

    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('fails the call when the plan leg fails, even if announcements are fine', async () => {
    services.dispose();
    const harness = setup({ 'operations-plan': () => new Response('gone', { status: 404 }) });

    const result = await withLadder(() => run());

    expect(errorOf(result).data?.reason).toBe('feed_contract_changed');
    expect(
      harness.calls.every(({ request }) => new URL(request.url).host === 'nasstatus.faa.gov'),
    ).toBe(true);
  });
});

describe('declared feed errors', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it.each(FEED_FAILURES)(
    '$label on operations-plan reaches the result as $reason',
    async ({ code, reason, respond }) => {
      services.dispose();
      setup({ 'operations-plan': respond });

      const result = await withLadder(() => run());

      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(code);
      expect(error.data?.reason).toBe(reason);
      const declared = getOperationsPlan.errors?.find((entry) => entry.reason === reason);
      expect(recoveryHint(error)).toBe(declared?.recovery);
      expect(contentText(result)).toContain(recoveryHint(error));
      expect(declared?.recovery).toContain(
        reason === 'feed_contract_changed'
          ? 'faa_delays_get_advisory'
          : 'faa_delays_get_operations_plan',
      );
    },
  );

  it('rejects a wrong-shaped plan body as feed_contract_changed', async () => {
    services.dispose();
    setup({ 'operations-plan': [] });

    const result = await withLadder(() => run());

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'feed_contract_changed' },
    });
  });

  it('carries pacer_shed with retryAfter', async () => {
    vi.spyOn(getNasStatusService(), 'getOperationsPlan').mockRejectedValue(
      rateLimited('queue full', { reason: 'pacer_shed', retryAfter: 4 }),
    );

    expect(errorOf(await run())).toMatchObject({ data: { reason: 'pacer_shed', retryAfter: 4 } });
  });
});

describe('format', () => {
  it('renders announcement links literally and keeps structured text verbatim', async () => {
    const text =
      'USE <FIX> [route](u) *literal*\n\n## Heading\n1. List\n---\nFCA005:NO_AR_ATLANTIC\t\u202e';
    services.dispose();
    setup({ 'miscellaneous-info': [{ event: text }] });
    const result = await run();
    expect(structured(result).announcements).toEqual([{ text }]);
    const tokens = commonmark.parse(contentText(result), {});
    expect(quotedText(tokens, 'USE')).toBe(text.replace('\t\u202e', ' '));
  });
  it('carries the same data as structuredContent', async () => {
    const text = contentText(await run());

    expect(text).toContain('**Fetched:** 2026-09-30T02:00:00.000Z');
    expect(text).toContain(
      '**Plan advisory:** ADVZY 82 · 2026-09-29 · https://www.fly.faa.gov/adv/adv_otherdis?advn=82&adv_date=09292026',
    );
    expect(text).toContain('## Terminal planned (3)');
    expect(text).toContain('1. after 1100 UTC · possible · airports: DCA');
    expect(text).toContain('> AFTER 1600 BOS GROUND STOP/DELAY PROGRAM EXPECTED');
    expect(text).toContain('2. after 1600 UTC · expected · airports: BOS');
    expect(text).toContain('3. after 1800 UTC · probable · airports: MIA, FLL');
    expect(text).toContain('## En-route planned (2)');
    expect(text).toContain('## ATCSCC announcements (1)');
    expect(text).toContain('> NEXT PLANNING WEBINAR 1115Z');
  });

  it('renders an empty announcements list as None', async () => {
    services.dispose();
    setup({ 'miscellaneous-info': [] });

    const text = contentText(await run());

    expect(text).toContain('## ATCSCC announcements (0)');
    expect(text).toContain('None.');
  });

  it('quotes multi-line plan and announcement text, every line prefixed', async () => {
    services.dispose();
    setup({
      'miscellaneous-info': [{ event: 'WEBINAR 1115Z\r\n## Injected\nSECOND LINE' }],
      'operations-plan': {
        enRoutePlanned: [],
        link: 'https://x.test/?advn=5&adv_date=09302026',
        terminalPlanned: [{ event: 'AFTER 1100\t-DCA GS\r\n## Plan injection POSSIBLE' }],
      },
    });

    const tokens = commonmark.parse(contentText(await run()), {});

    expect(quotedText(tokens, 'WEBINAR 1115Z')).toBe('WEBINAR 1115Z\n## Injected\nSECOND LINE');
    expect(quotedText(tokens, 'AFTER 1100')).toBe('AFTER 1100 DCA GS\n## Plan injection POSSIBLE');
  });

  it('keeps the parsed time out of an inline slot when upstream time carries a newline', async () => {
    services.dispose();
    setup({
      'operations-plan': {
        enRoutePlanned: [],
        link: 'https://x.test/?advn=5&adv_date=09302026',
        terminalPlanned: [
          { event: 'AFTER 1100\t-DCA GS POSSIBLE', time: '1215\r\n## Time injection' },
        ],
      },
    });

    const lines = contentText(await run()).split('\n');

    expect(lines.some((line) => line.startsWith('## Time injection'))).toBe(false);
  });
});
