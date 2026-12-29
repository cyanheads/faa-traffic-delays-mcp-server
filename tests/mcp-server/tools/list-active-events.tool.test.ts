/**
 * @fileoverview Tests for faa_delays_list_active_events: event_types normalization (blank and
 * empty read as unset), severity sort, whole-feed counts, the required enrichment on the
 * zero-result and under-cap pages, stale-delay, daily-closure-window, and skipped-row notices, the
 * en-route degrade paths
 * and AFP-only rethrow, declared feed errors, and format() fidelity and sanitizing.
 * @module tests/mcp-server/tools/list-active-events.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listActiveEvents } from '@/mcp-server/tools/definitions/list-active-events.tool.js';
import { EVENT_TYPES } from '@/mcp-server/tools/schemas.js';
import { getNasStatusService } from '@/services/nas-status/nas-status-service.js';
import {
  contentText,
  createClock,
  errorOf,
  type FeedName,
  type FeedOverride,
  feedHarness,
  installServices,
  type Responder,
  recoveryHint,
} from '../../helpers/faa-fakes.js';
import { FEED_FAILURES, withLadder } from '../../helpers/feed-failures.js';

type Overrides = Partial<Record<FeedName, FeedOverride | Responder>>;

let harness: ReturnType<typeof feedHarness>;
let services: { dispose: () => void };

function setup(overrides: Overrides = {}, start?: string): void {
  harness = feedHarness(overrides);
  services = installServices({ fetch: harness.fetch, now: createClock(start).now });
}

const run = (input: Record<string, unknown> = {}) =>
  runToolContract(listActiveEvents, input as never);

interface Structured {
  appliedEventTypes: string[];
  countsByType: Record<string, number | undefined>;
  enRouteFeed: string;
  events: { eventType: string; location: string; [key: string]: unknown }[];
  fetchedAt: string;
  notice?: string;
  shown: number;
  totalActive: number;
}
const structured = (result: Awaited<ReturnType<typeof run>>) =>
  result.structuredContent as unknown as Structured;
const locations = (result: Awaited<ReturnType<typeof run>>) =>
  structured(result).events.map((event) => `${event.eventType}:${event.location}`);

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
  setup();
});
afterEach(() => {
  services.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('event_types input', () => {
  it('discloses malformed airport sections and nested AFP profiles on both surfaces', async () => {
    services.dispose();
    setup({
      'airport-events': [{ airportId: 'SEA', groundStop: 'active' }],
      'enroute-events': [
        {
          airspaceFlowProgram: {
            afpName: 'FCA005',
            avgDelay: 7,
            fuelFlowAdvisoryDelayTime: {
              startTime: '2026-10-13T18:00:00Z',
              dasDelays: {
                dasDelay: [
                  { seq: 1, delay: 10 },
                  { seq: 3, delay: 90 },
                ],
              },
            },
          },
        },
      ],
    });
    const result = await run();
    expect(structured(result).events).toMatchObject([
      { location: 'FCA005', averageDelayMinutes: 7 },
    ]);
    expect(structured(result).events[0]?.afp).not.toHaveProperty('delayProfile');
    for (const text of [structured(result).notice, contentText(result)]) {
      expect(text).toContain('groundStop');
      expect(text).toContain('dasDelay');
      expect(text).toContain('unknown, not confirmed empty');
    }
  });
  const parse = (value: unknown) =>
    listActiveEvents.input.parse({ event_types: value }).event_types;

  it.each([
    ['a blank string', ''],
    ['whitespace', '   '],
    ['an empty array', []],
    ['null', null],
    ['undefined', undefined],
  ])('reads %s as unset', (_label, value) => {
    expect(parse(value)).toBeUndefined();
  });

  it('reads an omitted key as unset', () => {
    expect(listActiveEvents.input.parse({}).event_types).toBeUndefined();
  });

  it.each([
    ['gs', ['ground_stop']],
    ['GDP', ['ground_delay_program']],
    [' afp ', ['airspace_flow_program']],
    ['gs, gdp', ['ground_stop', 'ground_delay_program']],
    [
      ['Ground Stop', 'DEICING'],
      ['ground_stop', 'deicing'],
    ],
    [['closure-notam'], ['closure_notam']],
    ['airport_closure,departure_delay', ['airport_closure', 'departure_delay']],
    ['departure delay, arrival delay', ['departure_delay', 'arrival_delay']],
    ['departure delay', ['departure_delay']],
    ['Ground Stop,gdp afp', ['ground_stop', 'ground_delay_program', 'airspace_flow_program']],
    ['gs gdp', ['ground_stop', 'ground_delay_program']],
    [', , gs , , departure delay,,', ['ground_stop', 'departure_delay']],
  ])('normalizes %j', (input, expected) => {
    const parsed = listActiveEvents.input.safeParse({ event_types: input });
    expect(parsed.success && parsed.data.event_types).toEqual(expected);
  });

  it('accepts spelled-out types in a comma-separated string through the wire', async () => {
    const result = await run({ event_types: 'departure delay, arrival delay' });
    expect(structured(result).appliedEventTypes).toEqual(['departure_delay', 'arrival_delay']);
    expect(locations(result)).toEqual(['departure_delay:ORD', 'arrival_delay:BOS']);
  });

  it.each(['runway_fire', ' , ,', ',,,'])(
    'rejects event_types %j before I/O with the options in the hint',
    async (event_types) => {
      const result = await run({ event_types });
      expect(harness.calls).toHaveLength(0);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(errorOf(result).data?.reason).toBe('invalid_arguments');
      expect(contentText(result)).toContain('event_types');
      for (const type of EVENT_TYPES) expect(contentText(result)).toContain(type);
    },
  );

  it('rejects a non-string, non-array value', async () => {
    expect(listActiveEvents.input.safeParse({ event_types: 7 }).success).toBe(false);
  });

  it.each([
    ['a string of 10,000 whitespace-separated pieces', `${'- '.repeat(10_000)}x`],
    [
      'an array of 10,000 distinct unknown types',
      Array.from({ length: 10_000 }, (_, i) => `t${i}`),
    ],
  ])('bounds the rejection of %s to one issue per type plus one', async (_label, eventTypes) => {
    const result = await run({ event_types: eventTypes });

    const issues = errorOf(result).data?.issues as unknown[] | undefined;
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(issues?.length).toBeLessThanOrEqual(EVENT_TYPES.length + 1);
    expect(JSON.stringify(result).length).toBeLessThan(10_000);
  });

  it('dedupes before bounding the list, so repeats never push a valid type out', () => {
    expect(parse([...Array(20).fill('gs'), 'gdp'])).toEqual([
      'ground_stop',
      'ground_delay_program',
    ]);
  });

  it.each(['constructor', '__proto__'])(
    'passes %j to the enum as the word sent, never an inherited object member',
    (name) => {
      expect(z.parse(listActiveEvents.input.shape.event_types.in, name)).toEqual([name]);
    },
  );
});

describe('results', () => {
  it('ranks full freeForm closures above ground stops without changing row identity', async () => {
    services.dispose();
    const aseText =
      '!ASE 11/064 ASE AD AP CLSD EXC LIFE FLT HEL AND SAR HEL 30MIN PPR 2611040600-2611041400';
    const bareText = '!SNA 11/003 SNA AD AP CLSD 2611040600-2611041400';
    setup(
      {
        'airport-events': [
          { airportId: 'DEN', groundStop: { impactingCondition: 'thunderstorms' } },
          {
            airportId: 'ASE',
            freeForm: { simpleText: aseText },
            groundStop: { impactingCondition: 'snow' },
          },
          { airportId: 'SNA', freeForm: { simpleText: bareText } },
          {
            airportId: 'ALB',
            freeForm: { text: '!ALB 11/001 ALB AD AP CLSD 2611040600-2611041400' },
          },
          ...['LAS', 'LAX', 'SAN'].map((id) => ({
            airportId: id,
            freeForm: {
              simpleText: `!${id} 10/004 ${id} AD AP CLSD TO NON SKED TRANSIENT GA ACFT EXC PPR 2611040600-2611041400`,
            },
          })),
        ],
        'enroute-events': [],
      },
      '2026-11-04T08:28:00Z',
    );

    const result = await run();
    expect(locations(result)).toEqual([
      'closure_notam:ASE',
      'closure_notam:SNA',
      'ground_stop:ASE',
      'ground_stop:DEN',
      'closure_notam:ALB',
      'closure_notam:LAS',
      'closure_notam:LAX',
      'closure_notam:SAN',
    ]);
    expect(structured(result).events[0]).toEqual({
      closureText: aseText,
      eventType: 'closure_notam',
      location: 'ASE',
    });
    const rendered = contentText(result);
    expect(rendered).toContain(`> ${aseText}`);
    expect(rendered.indexOf('### closure_notam — SNA')).toBeLessThan(
      rendered.indexOf('### ground_stop — ASE'),
    );
    expect(rendered).toContain(
      '**By type:** airport_closure 0 · ground_stop 2 · ground_delay_program 0 · airspace_flow_program 0 · arrival_delay 0 · departure_delay 0 · closure_notam 6 · deicing 0',
    );

    const filtered = await run({ event_types: 'closure_notam' });
    expect(locations(filtered)).toEqual([
      'closure_notam:ASE',
      'closure_notam:SNA',
      'closure_notam:ALB',
      'closure_notam:LAS',
      'closure_notam:LAX',
      'closure_notam:SAN',
    ]);
    expect(structured(filtered).countsByType).toMatchObject({
      closure_notam: 6,
      airport_closure: 0,
      ground_stop: 2,
    });
    expect(contentText(filtered)).not.toContain('### ground_stop —');
    expect(locations(await run({ event_types: 'airport_closure' }))).toEqual([]);
  });

  it('lists every event sorted by severity, then magnitude, then location', async () => {
    const result = await run();

    expect(locations(result)).toEqual([
      'airport_closure:JFK',
      'ground_stop:DEN',
      'ground_delay_program:SEA',
      'ground_delay_program:ATL',
      'airspace_flow_program:FCAA05',
      'airspace_flow_program:FCA002',
      'departure_delay:ORD',
      'arrival_delay:BOS',
      'closure_notam:LAX',
      'deicing:MSP',
    ]);
  });

  it('sorts an Airspace Flow Program with no reported delay after ones that report one', async () => {
    const result = await run({ event_types: 'afp' });
    expect(locations(result)).toEqual([
      'airspace_flow_program:FCAA05',
      'airspace_flow_program:FCA002',
    ]);
  });

  it('keeps the sort transitive across rows with and without a reported delay', async () => {
    services.dispose();
    setup({
      'airport-events': [
        { airportId: 'CCC', groundDelay: { avgDelay: 10 } },
        { airportId: 'AAA', groundDelay: {} },
        { airportId: 'BBB', groundDelay: { avgDelay: 30 } },
        { airportId: 'DDD', groundDelay: {} },
      ],
      'enroute-events': [],
    });

    const result = await run({ event_types: 'gdp' });

    expect(locations(result)).toEqual([
      'ground_delay_program:BBB',
      'ground_delay_program:CCC',
      'ground_delay_program:AAA',
      'ground_delay_program:DDD',
    ]);
  });

  it('sorts arrival and departure delays together by band maximum', async () => {
    services.dispose();
    setup({
      'airport-events': [
        { airportId: 'AAA', arrivalDelay: { averageDelay: '15', trend: 'increasing' } },
        { airportId: 'BBB', departureDelay: { averageDelay: '45', trend: 'increasing' } },
        { airportId: 'CCC', arrivalDelay: { averageDelay: '30', trend: 'increasing' } },
      ],
    });

    const result = await run({ event_types: ['arrival_delay', 'departure_delay'] });

    expect(locations(result)).toEqual([
      'departure_delay:BBB',
      'arrival_delay:CCC',
      'arrival_delay:AAA',
    ]);
  });

  it('shows deicing entry expiration and update without claiming deicing ends then', async () => {
    services.dispose();
    const eventTime = '2026-12-28T17:45:00Z';
    const expTime = '2026-12-29T07:59:59Z';
    const updatedAt = '2026-12-28T18:05:27Z';
    setup({
      'airport-events': [
        { airportId: 'MSP', deicing: { eventTime, expTime, updatedAt } },
        { airportId: 'ORD', deicing: { expTime } },
      ],
    });
    const result = await run({ event_types: ['deicing'] });
    const events = structured(result).events;
    expect(events.find((event) => event.location === 'MSP')).toMatchObject({
      startTime: eventTime,
      endTime: expTime,
      updatedAt,
    });
    expect(events.find((event) => event.location === 'ORD')).toEqual({
      eventType: 'deicing',
      location: 'ORD',
      endTime: expTime,
    });
    const text = contentText(result);
    expect(text).toContain(eventTime);
    expect(text.split(`Entry expires: ${expTime}`)).toHaveLength(3);
    expect(text).toContain(`Updated: ${updatedAt}`);
    expect(text).not.toContain('end not reported');
  });

  it('maps GDP, delay band, closure, NOTAM, deicing, and AFP fields', async () => {
    const { events } = structured(await run());
    const byKey = new Map(events.map((event) => [`${event.eventType}:${event.location}`, event]));

    expect(byKey.get('ground_delay_program:SEA')).toMatchObject({
      advisory: { date: '2026-09-30', number: 3 },
      averageDelayMinutes: 55,
      locationName: 'Seattle-Tacoma International',
      maximumDelayMinutes: 117,
      reason: 'low ceilings',
    });
    expect(byKey.get('departure_delay:ORD')).toMatchObject({
      delayRangeMinutes: { max: 30, min: 16 },
      trend: 'increasing',
    });
    expect(byKey.get('airport_closure:JFK')).toEqual({
      closureText: '!JFK 09/412 JFK AD AP CLSD EXC EMERGENCY AND MILITARY 2609292000-2609300400',
      endTime: '2026-09-30T04:00:00Z',
      eventType: 'airport_closure',
      location: 'JFK',
      locationName: 'John F Kennedy International',
      startTime: '2026-09-29T20:00:00Z',
      updatedAt: '2026-09-29T19:30:00Z',
    });
    expect(byKey.get('closure_notam:LAX')?.closureText).toContain('!LAX 05/277');
    expect(byKey.get('deicing:MSP')).toMatchObject({ startTime: '2026-09-29T21:00:00Z' });
    expect(byKey.get('airspace_flow_program:FCAA05')).toMatchObject({
      advisory: { number: 45 },
      afp: {
        constrainedArea: { name: 'ZNY', type: 'artcc' },
        delayProfile: { averageDelayMinutes: [40, 44] },
        excludedDepartures: 'ZBW ZOB',
        filtersMatchAny: false,
      },
      averageDelayMinutes: 42.5,
      location: 'FCAA05',
    });
  });

  it('falls back to the closure wording when the FAA sends no NOTAM text', async () => {
    services.dispose();
    setup({
      'airport-events': [
        { airportId: 'PVD', airportClosure: { text: 'except HEL' } },
        { airportId: 'ASE', freeForm: { notamNumber: 64, text: 'except LIFE FLT HEL' } },
      ],
    });

    const result = await run({ event_types: ['airport_closure', 'closure_notam'] });

    expect(structured(result).events).toEqual([
      { closureText: 'except HEL', eventType: 'airport_closure', location: 'PVD' },
      { closureText: 'except LIFE FLT HEL', eventType: 'closure_notam', location: 'ASE' },
    ]);
    expect(contentText(result)).toContain('### airport_closure — PVD\n\n> except HEL');
    expect(contentText(result)).toContain('### closure_notam — ASE\n\n> except LIFE FLT HEL');
  });

  it("keeps each GDP row's feed startTime and endTime verbatim", async () => {
    const { events } = structured(await run({ event_types: 'gdp' }));
    expect(
      events.map(({ endTime, location, startTime }) => ({ endTime, location, startTime })),
    ).toEqual([
      { endTime: '2026-09-30T05:59:00Z', location: 'SEA', startTime: '2026-09-30T01:00:00Z' },
      { endTime: '2026-09-30T03:00:00Z', location: 'ATL', startTime: '2026-09-29T23:00:00Z' },
    ]);
  });

  it('adds programStartTime to GDP rows, in both surfaces, beside the revision startTime', async () => {
    const result = await run({ event_types: 'gdp' });
    const byLocation = new Map(structured(result).events.map((event) => [event.location, event]));

    expect(byLocation.get('ATL')).toMatchObject({
      endTime: '2026-09-30T03:00:00Z',
      programStartTime: '2026-09-29T20:55:00Z',
      startTime: '2026-09-29T23:00:00Z',
    });
    expect(byLocation.get('SEA')).toMatchObject({
      programStartTime: '2026-09-30T01:00:00Z',
      startTime: '2026-09-30T01:00:00Z',
    });
    expect(contentText(result)).toContain(
      '- Window: 2026-09-29T23:00:00Z → 2026-09-30T03:00:00Z\n- Program start: 2026-09-29T20:55:00Z (the window above is the current revision)',
    );
  });

  it('prints the revision note only on a GDP whose window start differs from its program start', async () => {
    const text = contentText(await run({ event_types: 'gdp' }));

    expect(text).toContain(
      '- Window: 2026-09-30T01:00:00Z → 2026-09-30T05:59:00Z\n- Program start: 2026-09-30T01:00:00Z\n',
    );
    expect(text.match(/current revision/g)).toHaveLength(1);
  });

  it('prints no revision note for a GDP with no Window line', async () => {
    services.dispose();
    setup({
      'airport-events': [
        {
          airportId: 'AUS',
          groundDelay: { fuelFlowAdvisoryDelayTime: { startTime: '2026-10-01T17:55:00Z' } },
        },
      ],
      'enroute-events': [],
    });

    const result = await run();

    expect(structured(result).events[0]).toEqual({
      eventType: 'ground_delay_program',
      location: 'AUS',
      programStartTime: '2026-10-01T17:55:00Z',
    });
    const text = contentText(result);
    expect(text).not.toContain('- Window:');
    expect(text).toMatch(/^- Program start: 2026-10-01T17:55:00Z$/m);
    expect(text).not.toContain('current revision');
  });

  it('omits programStartTime from a GDP row whose feed gives no cumulative start', async () => {
    services.dispose();
    setup({
      'airport-events': [
        {
          airportId: 'AUS',
          groundDelay: {
            fuelFlowAdvisoryDelayTime: {
              dasDelays: {
                dasDelay: [{ delay: 41, seq: 1 }],
                delayTimeAmount: '2026-10-01T17:45:00.000+00:00',
              },
            },
            startTime: '2026-10-01T20:45:00Z',
          },
        },
      ],
      'enroute-events': [],
    });

    const result = await run();

    expect(structured(result).events[0]).toEqual({
      eventType: 'ground_delay_program',
      location: 'AUS',
      startTime: '2026-10-01T20:45:00Z',
    });
    expect(contentText(result)).not.toContain('Program start');
  });

  it("anchors an Airspace Flow Program's delay profile on the quarter hour, in both surfaces", async () => {
    services.dispose();
    setup({
      'airport-events': [],
      'enroute-events': [
        {
          airspaceFlowProgram: {
            afpName: 'FCA009',
            fuelFlowAdvisoryDelayTime: {
              dasDelays: {
                dasDelay: [
                  { delay: 40, seq: 1 },
                  { delay: 44, seq: 2 },
                ],
              },
              startTime: '2026-07-15T18:10:00Z',
            },
            startTime: '2026-07-15T18:10:00Z',
          },
        },
      ],
    });

    const result = await run({ event_types: 'afp' });
    const [afp] = structured(result).events;

    expect(afp).toMatchObject({
      afp: { delayProfile: { averageDelayMinutes: [40, 44], startTime: '2026-07-15T18:00:00Z' } },
      startTime: '2026-07-15T18:10:00Z',
    });
    expect(afp).not.toHaveProperty('programStartTime');
    expect(contentText(result)).toContain(
      '- Delay profile: 40, 44 min (15-min intervals from 2026-07-15T18:00:00Z)',
    );
  });

  it('derives a decreasing arrival delay band below the average, in both surfaces', async () => {
    const result = await run({ event_types: 'arrival_delay' });

    expect(structured(result).events).toEqual([
      {
        delayRangeMinutes: { max: 29, min: 15 },
        eventType: 'arrival_delay',
        location: 'BOS',
        locationName: 'General Edward Lawrence Logan International',
        reason: 'WEATHER:Low Ceilings',
        trend: 'decreasing',
        updatedAt: '2026-09-29T23:45:00Z',
      },
    ]);
    expect(contentText(result)).toContain('- Delay band: 15–29 min, decreasing');
  });

  it('omits a delay range when the feed gave no usable band', async () => {
    services.dispose();
    setup({
      'airport-events': [{ airportId: 'SEA', departureDelay: { reason: 'volume' } }],
      'enroute-events': [],
    });
    const [event] = structured(await run()).events;
    expect(event).toMatchObject({ eventType: 'departure_delay', reason: 'volume' });
    expect(event).not.toHaveProperty('delayRangeMinutes');
  });

  it.each([
    ['only a minimum', { min: '16 minutes' }, { min: 16 }],
    ['only a maximum', { max: '30 minutes' }, { max: 30 }],
  ])('keeps the known bound of a band that reports %s', async (_label, arrivalDeparture, range) => {
    services.dispose();
    setup({
      'airport-events': [{ airportId: 'SEA', departureDelay: { arrivalDeparture } }],
      'enroute-events': [],
    });
    const [event] = structured(await run()).events;
    expect(event).toMatchObject({ eventType: 'departure_delay', location: 'SEA' });
    expect(event?.delayRangeMinutes).toEqual(range);
  });

  it('omits feed numbers too large to represent instead of failing the list', async () => {
    services.dispose();
    setup({
      'airport-events': `[
        {"airportId": "SEA", "groundDelay": {"avgDelay": 55,
          "advisoryUrl": "https://www.fly.faa.gov/adv/adv_otherdis.jsp?advn=${'9'.repeat(25)}&adv_date=09302026"}},
        {"airportId": "ORD", "departureDelay": {"arrivalDeparture":
          {"min": "${'9'.repeat(400)} minutes", "max": "30 minutes"}}},
        {"airportId": "BOS", "arrivalDelay": {"averageDelay": 1e999, "trend": "increasing"}}
      ]`,
      'enroute-events': [],
    });

    const result = await run();

    expect(result.isError).toBeFalsy();
    const byKey = new Map(
      structured(result).events.map((event) => [`${event.eventType}:${event.location}`, event]),
    );
    expect(byKey.get('ground_delay_program:SEA')).toEqual({
      averageDelayMinutes: 55,
      eventType: 'ground_delay_program',
      location: 'SEA',
    });
    expect(byKey.get('departure_delay:ORD')?.delayRangeMinutes).toEqual({ max: 30 });
    expect(byKey.get('arrival_delay:BOS')).not.toHaveProperty('delayRangeMinutes');
  });

  it('sorts a one-sided band by its known bound, ahead of a delay with no band', async () => {
    services.dispose();
    setup({
      'airport-events': [
        { airportId: 'AAA', arrivalDelay: { reason: 'volume' } },
        { airportId: 'BBB', departureDelay: { arrivalDeparture: { min: '46 minutes' } } },
        { airportId: 'CCC', arrivalDelay: { averageDelay: '15', trend: 'increasing' } },
        { airportId: 'DDD', arrivalDelay: { arrivalDeparture: { max: '45 minutes' } } },
      ],
    });

    const result = await run({ event_types: ['arrival_delay', 'departure_delay'] });

    expect(locations(result)).toEqual([
      'departure_delay:BBB',
      'arrival_delay:DDD',
      'arrival_delay:CCC',
      'arrival_delay:AAA',
    ]);
  });
});

describe('daily closure window', () => {
  /** PVD and SNA as listed at 2026-11-04T08:28Z: closed 0515–1030Z and 0730–1415Z daily. */
  const PVD_CLOSURE = {
    endTime: '2026-11-04T10:30:00Z',
    issuedDate: '2026-11-01T20:01:00Z',
    notamNumber: 5,
    simpleText: '!PVD 11/005 PVD AD AP CLSD EXC HEL DLY 0515-1030 2611030515-2611041030',
    startTime: '2026-11-03T05:15:00Z',
    text: 'except HEL DLY 0515-1030',
    updatedAt: '2026-11-01T20:06:09Z',
  };
  const SNA_CLOSURE = {
    endTime: '2026-11-08T14:15:00Z',
    simpleText: '!SNA 11/003 SNA AD AP CLSD DLY 0730-1415 2611030730-2611081415',
    startTime: '2026-11-03T07:30:00Z',
    text: 'DLY 0730-1415',
  };
  const PVD_NOTICE =
    'PVD airport closure applies daily 0515–1030 UTC and is not in effect at fetchedAt; its next window starts 2026-11-04T05:15:00Z.';

  /** At 12:23Z on Nov 3, SNA is inside its window and PVD between its windows. */
  beforeEach(() => {
    services.dispose();
    setup(
      {
        'airport-events': [
          { airportId: 'PVD', airportClosure: PVD_CLOSURE },
          { airportId: 'SNA', airportClosure: SNA_CLOSURE },
          { airportId: 'DEN', groundStop: { impactingCondition: 'thunderstorms' } },
          { airportId: 'ORD', departureDelay: { averageDelay: '15', trend: 'increasing' } },
          { airportId: 'LAX', freeForm: { simpleText: '!LAX 05/277 LAX AD AP CLSD TO GA' } },
          { airportId: 'MSP', deicing: { eventTime: '2026-11-03T11:00:00Z' } },
        ],
        'enroute-events': [],
      },
      '2026-11-03T12:23:00Z',
    );
  });

  it('ranks a closure inside its window first and one between windows with closure NOTAMs', async () => {
    const result = await run();

    expect(locations(result)).toEqual([
      'airport_closure:SNA',
      'ground_stop:DEN',
      'departure_delay:ORD',
      'closure_notam:LAX',
      'airport_closure:PVD',
      'deicing:MSP',
    ]);
    expect(structured(result).countsByType).toMatchObject({ airport_closure: 2, closure_notam: 1 });
  });

  it('carries the daily window and whether it is in effect on the row', async () => {
    const byLocation = new Map(
      structured(await run({ event_types: 'airport_closure' })).events.map((event) => [
        event.location,
        event,
      ]),
    );

    expect(byLocation.get('PVD')).toEqual({
      closureText: PVD_CLOSURE.simpleText,
      dailyWindowUtc: { end: '1030', start: '0515' },
      endTime: '2026-11-04T10:30:00Z',
      eventType: 'airport_closure',
      inEffect: false,
      location: 'PVD',
      startTime: '2026-11-03T05:15:00Z',
      updatedAt: '2026-11-01T20:06:09Z',
    });
    expect(byLocation.get('SNA')).toMatchObject({
      dailyWindowUtc: { end: '1415', start: '0730' },
      inEffect: true,
    });
    expect(byLocation.get('SNA')).not.toHaveProperty('updatedAt');
  });

  it('names the next window of a closure not in effect, on both surfaces', async () => {
    const result = await run();
    const text = contentText(result);

    expect(structured(result).notice).toBe(PVD_NOTICE);
    expect(text).toContain(PVD_NOTICE);
    expect(text).toContain(
      '### airport_closure — PVD\n- Window: 2026-11-03T05:15:00Z → 2026-11-04T10:30:00Z · daily 0515–1030 UTC, not in effect',
    );
    expect(text).toContain(
      '### airport_closure — SNA\n- Window: 2026-11-03T07:30:00Z → 2026-11-08T14:15:00Z · daily 0730–1415 UTC, in effect',
    );
  });

  it('checks only the rows the event_types filter returns', async () => {
    expect(structured(await run({ event_types: 'gs' })).notice).toBeUndefined();
  });

  it('sorts every airport closure first once all are in effect', async () => {
    services.dispose();
    setup(
      {
        'airport-events': [
          { airportId: 'PVD', airportClosure: PVD_CLOSURE },
          { airportId: 'DEN', groundStop: { impactingCondition: 'thunderstorms' } },
        ],
        'enroute-events': [],
      },
      '2026-11-04T08:28:00Z',
    );

    expect(locations(await run())).toEqual(['airport_closure:PVD', 'ground_stop:DEN']);
  });

  it.each([
    ['2026-11-03T12:23:00Z', false, ['ground_stop:DEN', 'closure_notam:PVD']],
    ['2026-11-04T08:28:00Z', true, ['closure_notam:PVD', 'ground_stop:DEN']],
  ])(
    'uses a full freeForm closure window for national rank at %s',
    async (at, inEffect, expected) => {
      services.dispose();
      setup(
        {
          'airport-events': [
            { airportId: 'PVD', freeForm: PVD_CLOSURE },
            { airportId: 'DEN', groundStop: { impactingCondition: 'thunderstorms' } },
          ],
          'enroute-events': [],
        },
        at,
      );
      const result = await run();

      expect(locations(result)).toEqual(expected);
      expect(structured(result).events.find((event) => event.location === 'PVD')).toMatchObject({
        closureText: PVD_CLOSURE.simpleText,
        dailyWindowUtc: { start: '0515', end: '1030' },
        inEffect,
      });
      expect(contentText(result).match(/^### .+$/gm)).toEqual(
        expected.map((key) => `### ${key.replace(':', ' — ')}`),
      );
      expect(contentText(result)).toContain(
        `daily 0515–1030 UTC, ${inEffect ? 'in effect' : 'not in effect'}`,
      );
    },
  );
});

describe('enrichment and filtering', () => {
  it('reports whole-feed counts and totals with no filter', async () => {
    const data = structured(await run());

    expect(data).toMatchObject({
      appliedEventTypes: [...EVENT_TYPES],
      countsByType: {
        airport_closure: 1,
        airspace_flow_program: 2,
        arrival_delay: 1,
        closure_notam: 1,
        deicing: 1,
        departure_delay: 1,
        ground_delay_program: 2,
        ground_stop: 1,
      },
      enRouteFeed: 'ok',
      shown: 10,
      totalActive: 10,
    });
    expect(data.notice).toBeUndefined();
  });

  it('filters rows but keeps counts over the whole feed', async () => {
    const data = structured(await run({ event_types: 'gs, gdp' }));

    expect(locations(await run({ event_types: 'gs, gdp' }))).toEqual([
      'ground_stop:DEN',
      'ground_delay_program:SEA',
      'ground_delay_program:ATL',
    ]);
    expect(data).toMatchObject({
      appliedEventTypes: ['ground_stop', 'ground_delay_program'],
      shown: 3,
      totalActive: 10,
    });
    expect(data.countsByType.arrival_delay).toBe(1);
  });

  it('dedupes a repeated type in the applied filter', async () => {
    const data = structured(await run({ event_types: ['gs', 'ground_stop'] }));
    expect(data.appliedEventTypes).toEqual(['ground_stop']);
    expect(data.events).toHaveLength(1);
  });

  it.each([
    ['a blank string', ''],
    ['an empty array', []],
    ['omitted', undefined],
  ])('treats %s as no filter', async (_label, value) => {
    const data = structured(await run(value === undefined ? {} : { event_types: value }));
    expect(data.appliedEventTypes).toEqual([...EVENT_TYPES]);
    expect(data.shown).toBe(10);
  });

  it('explains a filter that matches nothing while other events are active', async () => {
    services.dispose();
    setup({
      'airport-events': [{ airportId: 'SEA', deicing: { eventTime: '2026-09-29T21:00:00Z' } }],
      'enroute-events': [],
    });

    const data = structured(await run({ event_types: 'gs' }));

    expect(data).toMatchObject({ shown: 0, totalActive: 1 });
    expect(data.notice).toContain(
      'No active ground_stop events; 1 other events are active (see countsByType).',
    );
  });

  it.each([
    ['skipped airport', [{ groundStop: {} }]],
    ['unreadable section', [{ airportId: 'SEA', groundStop: 'unreadable' }]],
  ])('qualifies the filtered zero when airport data was partial (%s)', async (_case, partial) => {
    services.dispose();
    setup({
      'airport-events': [{ airportId: 'SNA', freeForm: { text: 'GA restrictions' } }, ...partial],
      'enroute-events': [],
    });
    const result = await run({ event_types: 'gs' });
    expect(structured(result).countsByType.ground_stop).toBe(0);
    for (const surface of [structured(result).notice, contentText(result)]) {
      expect(surface).toContain('No ground_stop events were found in the readable feed rows');
      expect(surface).not.toContain('No active ground_stop');
    }
  });

  it('keeps a readable empty AFP result without declaring an incomplete nationwide snapshot quiet', async () => {
    services.dispose();
    setup({ 'airport-events': [{ airportId: 'SEA' }, { groundStop: {} }], 'enroute-events': [] });
    const result = await run({ event_types: 'afp' });
    for (const surface of [structured(result).notice, contentText(result)]) {
      expect(surface).toContain('No Airspace Flow Programs are active');
      expect(surface).toContain('1 FAA feed row could not be read');
      expect(surface).not.toContain('no active traffic management events nationwide');
    }
  });

  describe('zero-result page', () => {
    beforeEach(() => {
      services.dispose();
      setup({ 'airport-events': [], 'enroute-events': [] });
    });

    it('returns required enrichment with zero counts and the nationwide-quiet notice', async () => {
      const result = await run();

      expect(result.isError).toBeFalsy();
      const data = structured(result);
      expect(data.events).toEqual([]);
      expect(data).toMatchObject({
        countsByType: {
          airport_closure: 0,
          airspace_flow_program: 0,
          arrival_delay: 0,
          closure_notam: 0,
          deicing: 0,
          departure_delay: 0,
          ground_delay_program: 0,
          ground_stop: 0,
        },
        enRouteFeed: 'ok',
        shown: 0,
        totalActive: 0,
      });
      expect(data.notice).toContain(
        'The FAA reports no active traffic management events nationwide.',
      );
      expect(contentText(result)).toContain(
        '**By type:** airport_closure 0 · ground_stop 0 · ground_delay_program 0 · airspace_flow_program 0 · arrival_delay 0 · departure_delay 0 · closure_notam 0 · deicing 0',
      );
    });

    it('adds the no-AFP notice when the filter asks for AFPs', async () => {
      const data = structured(await run({ event_types: 'afp' }));
      expect(data.notice).toContain('No Airspace Flow Programs are active');
    });
  });

  describe('under-cap page', () => {
    it('returns required enrichment for a partial page: one listed airport, empty en-route', async () => {
      services.dispose();
      setup({
        'airport-events': [{ airportId: 'SEA', groundStop: { impactingCondition: 'wx' } }],
        'enroute-events': [],
      });

      const result = await run();
      const data = structured(result);

      expect(result.isError).toBeFalsy();
      expect(data).toMatchObject({ enRouteFeed: 'ok', shown: 1, totalActive: 1 });
      expect(data.countsByType).toMatchObject({ airspace_flow_program: 0, ground_stop: 1 });
      expect(data.notice).toBeUndefined();
    });

    it('returns required enrichment when the filter leaves fewer rows than the feed holds', async () => {
      const result = await run({ event_types: 'deicing' });
      expect(result.isError).toBeFalsy();
      expect(structured(result)).toMatchObject({ shown: 1, totalActive: 10 });
    });
  });

  it('reports skipped rows from both feeds', async () => {
    services.dispose();
    setup({
      'airport-events': [{ airportId: 'SEA', deicing: {} }, { junk: 1 }],
      'enroute-events': [{ airspaceFlowProgram: { afpName: 'F' } }, { airspaceFlowProgram: {} }],
    });

    expect(structured(await run()).notice).toContain(
      '2 FAA feed rows could not be read and were skipped.',
    );
  });

  it('reports one skipped row in the singular', async () => {
    services.dispose();
    setup({ 'airport-events': [{ airportId: 'SEA', deicing: {} }, { junk: 1 }] });

    expect(structured(await run()).notice).toContain(
      '1 FAA feed row could not be read and was skipped.',
    );
  });

  describe('stale delay rows', () => {
    it('flags each arrival or departure delay last updated more than 6 h before the snapshot', async () => {
      services.dispose();
      setup({}, '2026-09-30T08:00:00Z');

      const { notice } = structured(await run());

      expect(notice).toContain(
        'ORD departure delay was last updated 8 h ago; the FAA feed can keep a delay entry after it lapses.',
      );
      expect(notice).toContain('BOS arrival delay was last updated 8 h ago');
    });

    it('leaves out stale delays the event_types filter excluded', async () => {
      services.dispose();
      setup({}, '2026-09-30T08:00:00Z');

      const { notice } = structured(await run({ event_types: 'gs, departure delay' }));

      expect(notice).toContain('ORD departure delay was last updated 8 h ago');
      expect(notice).not.toContain('BOS arrival delay');
      expect(structured(await run({ event_types: 'gs' })).notice).toBeUndefined();
    });

    it('does not flag a delay at exactly 6 h', async () => {
      services.dispose();
      setup({}, '2026-09-30T05:15:00Z');
      expect(structured(await run()).notice).toBeUndefined();
    });

    it('keeps the named airport identifier literal on both notice surfaces', async () => {
      services.dispose();
      setup(
        {
          'airport-events': [
            {
              airportId: 'ORD\n*North* [arrival]',
              departureDelay: {
                averageDelay: '15',
                trend: 'increasing',
                updateTime: '2026-09-29T23:15:00Z',
              },
            },
          ],
          'enroute-events': [],
        },
        '2026-09-30T08:00:00Z',
      );

      const result = await run();
      const notice =
        'ORD *NORTH* [ARRIVAL] departure delay was last updated 8 h ago; the FAA feed can keep a delay entry after it lapses.';
      expect(structured(result).notice).toBe(notice);
      const tokens = new MarkdownIt('commonmark').parse(contentText(result), {});
      const quote = tokens.findIndex((token) => token.type === 'blockquote_open');
      expect(quote).toBeGreaterThanOrEqual(0);
      expect(tokens[quote + 2]?.children?.map((token) => [token.type, token.content])).toEqual([
        ['text', notice],
      ]);
    });
  });
});

describe('en-route degrade paths', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('degrades to unavailable when the en-route feed is down, omitting AFP counts', async () => {
    services.dispose();
    setup({ 'enroute-events': () => new Response('down', { status: 503 }) });

    const result = await withLadder(() => run());
    const data = structured(result);

    expect(result.isError).toBeFalsy();
    expect(data.enRouteFeed).toBe('unavailable');
    expect(data.countsByType).not.toHaveProperty('airspace_flow_program');
    expect(data.events.some((event) => event.eventType === 'airspace_flow_program')).toBe(false);
    expect(data.totalActive).toBe(8);
    expect(data.notice).toContain('The FAA en-route feed could not be read');
    expect(contentText(result)).toContain('airspace_flow_program unknown');
  });

  it('reports format_changed when the en-route feed changed shape', async () => {
    services.dispose();
    setup({ 'enroute-events': { unexpected: 'object' } });

    const result = await withLadder(() => run());
    const data = structured(result);

    expect(data.enRouteFeed).toBe('format_changed');
    expect(data.notice).toContain('returned a format this server does not read');
    expect(data.notice).not.toContain('could not be read');
    expect(data.events.length).toBeGreaterThan(0);
  });

  it('reports format_changed for a 404 en-route path', async () => {
    services.dispose();
    setup({ 'enroute-events': () => new Response('gone', { status: 404 }) });

    expect(structured(await withLadder(() => run())).enRouteFeed).toBe('format_changed');
  });

  it('degrades with the other types requested too, unless AFPs are the only type', async () => {
    services.dispose();
    setup({ 'enroute-events': () => new Response('gone', { status: 404 }) });

    const mixed = await withLadder(() => run({ event_types: ['gs', 'afp'] }));
    expect(mixed.isError).toBeFalsy();
    expect(locations(mixed)).toEqual(['ground_stop:DEN']);
  });

  it.each([
    ['format_changed', {}],
    ['unavailable', () => new Response('down', { status: 503 })],
  ])(
    'limits the empty-filter notice to known counts when en-route is %s',
    async (state, enRoute) => {
      services.dispose();
      setup({
        'airport-events': [{ airportId: 'SNA', freeForm: { text: 'GA restrictions' } }],
        'enroute-events': enRoute,
      });

      const result = await withLadder(() => run({ event_types: ['gs', 'afp'] }));
      const data = structured(result);
      expect(data).toMatchObject({
        appliedEventTypes: ['ground_stop', 'airspace_flow_program'],
        enRouteFeed: state,
        events: [],
        totalActive: 1,
        shown: 0,
      });
      expect(data.countsByType.ground_stop).toBe(0);
      expect(data.countsByType).not.toHaveProperty('airspace_flow_program');
      for (const surface of [data.notice, contentText(result)]) {
        expect(surface).toContain('No active ground_stop events');
        expect(surface).toContain('Airspace Flow Programs are missing');
      }
      expect(contentText(result)).toContain(
        '**By type:** airport_closure 0 · ground_stop 0 · ground_delay_program 0 · airspace_flow_program unknown · arrival_delay 0 · departure_delay 0 · closure_notam 1 · deicing 0',
      );
    },
  );

  it('rethrows the en-route failure when AFPs are the only type requested', async () => {
    services.dispose();
    setup({ 'enroute-events': () => new Response('gone', { status: 404 }) });

    const result = await withLadder(() => run({ event_types: 'afp' }));

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      data: { reason: 'feed_contract_changed' },
    });
  });

  it('still fails when the airport leg fails, even if the en-route leg is fine', async () => {
    services.dispose();
    setup({ 'airport-events': () => new Response('gone', { status: 404 }) });

    const result = await withLadder(() => run());

    expect(errorOf(result).data?.reason).toBe('feed_contract_changed');
  });

  it('rethrows the en-route failure when the caller was cancelled', async () => {
    const controller = new AbortController();
    await getNasStatusService().getAirportEvents(
      (await import('@cyanheads/mcp-ts-core/testing')).createMockContext(),
    );
    controller.abort(new Error('client cancelled'));

    const result = await runToolContract(
      listActiveEvents,
      {},
      { context: { signal: controller.signal } },
    );

    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });
});

describe('declared feed errors', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it.each(FEED_FAILURES)(
    '$label on airport-events reaches the result as $reason',
    async ({ code, reason, respond }) => {
      services.dispose();
      setup({ 'airport-events': respond });

      const result = await withLadder(() => run());

      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(code);
      expect(error.data?.reason).toBe(reason);
      const declared = listActiveEvents.errors?.find((entry) => entry.reason === reason);
      expect(recoveryHint(error)).toBe(declared?.recovery);
      expect(declared?.recovery).toContain(
        reason === 'feed_contract_changed'
          ? 'faa_delays_get_advisory'
          : 'faa_delays_list_active_events',
      );
    },
  );

  it('reports a sustained 429 on both feeds as upstream_rate_limited, not pacer_shed', async () => {
    services.dispose();
    const throttled = () => new Response('slow', { headers: { 'retry-after': '5' }, status: 429 });
    setup({ 'airport-events': throttled, 'enroute-events': throttled });

    const error = errorOf(await withLadder(() => run()));

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'upstream_rate_limited' },
    });
    expect(error.data?.retryAfter).toBeGreaterThanOrEqual(5);
  });

  it('carries pacer_shed with retryAfter', async () => {
    vi.spyOn(getNasStatusService(), 'getAirportEvents').mockRejectedValue(
      rateLimited('queue full', { reason: 'pacer_shed', retryAfter: 9 }),
    );

    const result = await run();

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'pacer_shed', retryAfter: 9 },
    });
  });
});

describe('format', () => {
  it('renders AFP comment links literally and keeps structured text verbatim', async () => {
    const comments = 'USE <FIX> [route](u) *literal*\nFCA005:NO_AR_ATLANTIC\t\u202e';
    services.dispose();
    setup({
      'airport-events': [],
      'enroute-events': [{ airspaceFlowProgram: { afpName: 'FCA005' }, comments }],
    });
    const result = await run();
    expect(structured(result).events[0]?.afp).toMatchObject({ comments });
    const tokens = new MarkdownIt('commonmark').parse(contentText(result), {});
    const quote = tokens.findIndex((token) => token.type === 'blockquote_open');
    expect(tokens.slice(quote, quote + 5).map((token) => token.type)).toEqual([
      'blockquote_open',
      'paragraph_open',
      'inline',
      'paragraph_close',
      'blockquote_close',
    ]);
    expect(tokens[quote + 2]?.children?.map((token) => [token.type, token.content])).toEqual([
      ['text', 'USE <FIX> [route](u) *literal*'],
      ['hardbreak', ''],
      ['text', 'FCA005:NO_AR_ATLANTIC '],
    ]);
  });
  it('renders each event with the fields a caller acts on and the enrichment trailer', async () => {
    const text = contentText(await run());

    expect(text).toContain('### airport_closure — JFK (John F Kennedy International)');
    expect(text).toContain('- Delay: average 55 min, maximum 117 min');
    expect(text).toContain('- Delay band: 16–30 min, increasing');
    expect(text).toContain('- Probability of extension: high');
    expect(text).toContain(
      '- Advisory: ADVZY 12 · 2026-09-29 · https://www.fly.faa.gov/adv/adv_otherdis?advn=12&adv_date=09292026',
    );
    expect(text).toContain('- Constrained area: artcc ZNY');
    expect(text).toContain('- Altitudes: floor 000, ceiling 600');
    expect(text).toContain('- Filters match: all (AND)');
    expect(text).toContain('- Excluded departures: ZBW ZOB');
    expect(text).toContain(
      '- Delay profile: 40, 44 min (15-min intervals from 2026-07-15T18:00:00Z)',
    );
    expect(text).toContain('> EXPECT EDCTS FOR FLIGHTS WESTBOUND THROUGH FCAA05.');
    expect(text).toContain(
      '**By type:** airport_closure 1 · ground_stop 1 · ground_delay_program 2',
    );
    expect(text).toContain('**Event types:** all');
    expect(text).toContain('**Total active:** 10');
  });

  it('lists the applied types when filtered', async () => {
    expect(contentText(await run({ event_types: 'gs,gdp' }))).toContain(
      '**Event types:** ground_stop, ground_delay_program',
    );
  });

  it('renders sparse rows without inventing facts', async () => {
    services.dispose();
    setup({ 'airport-events': [{ airportId: 'SEA', deicing: {} }], 'enroute-events': [] });

    const text = contentText(await run());

    expect(text).toContain('### deicing — SEA');
    expect(text).not.toMatch(/undefined|NaN/);
  });

  it('names or leaves out a value the FAA did not report, never a placeholder', () => {
    const blocks = listActiveEvents.format?.({
      events: [
        {
          eventType: 'ground_delay_program',
          location: 'SEA',
          maximumDelayMinutes: 96,
          startTime: '2026-09-30T01:00:00Z',
        },
        { endTime: '2026-09-30T04:00:00Z', eventType: 'ground_stop', location: 'DEN' },
        {
          afp: { altitudeCeiling: '600', constrainedArea: { type: 'fca' } },
          averageDelayMinutes: 40,
          eventType: 'airspace_flow_program',
          location: 'FCA001',
        },
        {
          delayRangeMinutes: { min: 16 },
          eventType: 'arrival_delay',
          location: 'BOS',
          trend: 'increasing',
        },
        { delayRangeMinutes: { max: 30 }, eventType: 'departure_delay', location: 'ORD' },
      ],
      fetchedAt: 'now',
    });
    const text = blocks?.[0]?.type === 'text' ? blocks[0].text : '';

    expect(text).toContain('- Delay: maximum 96 min');
    expect(text).toContain('- Window: from 2026-09-30T01:00:00Z (end not reported)');
    expect(text).toContain('- Window: until 2026-09-30T04:00:00Z (start not reported)');
    expect(text).toContain('- Delay: average 40 min');
    expect(text).toContain('- Altitudes: ceiling 600');
    expect(text).toContain('- Delay band: at least 16 min, increasing');
    expect(text).toContain('- Delay band: up to 30 min');
    expect(text).not.toContain('?');
  });

  it('keeps CR/LF/TAB out of inline slots and quotes multi-line text', async () => {
    services.dispose();
    setup({
      'airport-events': [
        {
          airportId: 'SEA',
          airportClosure: { text: 'CLOSED\r\n## Closure injection' },
          airportLongName: 'Sea\r\n### Name injection',
          groundDelay: {
            fuelFlowAdvisoryDelayTime: {
              startTime: '2026-09-30T01:00:00Z\r\n### Program start injection',
            },
            impactingCondition: 'ceil\r\n### Reason injection',
            startTime: '2026-09-30T01:00:00Z\n### Start injection',
            updatedAt: '2026-09-30T00:17:04Z\r\n### Updated injection',
          },
        },
      ],
      'enroute-events': [
        {
          airspaceFlowProgram: {
            afpName: 'FCA\r\n### Afp injection',
            fuelFlowAdvisoryDelayTime: {
              dasDelays: { dasDelay: [{ delay: 40, seq: 1 }] },
              startTime: '2026-09-30T01:00:00Z\n### Profile injection',
            },
            impactingCondition: 'wx\n### Afp reason',
          },
          comments: 'ONE\r\nTWO\n### Comment injection',
          departsAny: 'ZNY\r\n### Dep injection',
        },
      ],
    });

    const text = contentText(await run());
    const lines = text.split('\n');

    for (const injected of [
      '### Name injection',
      '### Reason injection',
      '### Afp injection',
      '### Afp reason',
      '### Dep injection',
      '## Closure injection',
      '### Start injection',
      '### Program start injection',
      '### Updated injection',
      '### Profile injection',
    ]) {
      expect(
        lines.some((line) => line.startsWith(injected)),
        injected,
      ).toBe(false);
    }
    expect(text).toContain('- Program start: 2026-09-30T01:00:00Z ### Program start injection');
    expect(lines).toContain('> CLOSED\\');
    expect(lines).toContain('> \\## Closure injection');
    expect(lines).toContain('> TWO\\');
    expect(lines).toContain('> \\### Comment injection');
  });

  it('keeps structuredContent verbatim', async () => {
    services.dispose();
    setup({
      'airport-events': [{ airportId: 'SEA', airportClosure: { text: 'A\r\nB' } }],
      'enroute-events': [],
    });

    expect(structured(await run()).events[0]?.closureText).toBe('A\r\nB');
  });
});
