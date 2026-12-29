/**
 * @fileoverview Tests for faa_delays_get_advisory: number and date normalization, the found and
 * miss outcomes (sentAt and the effective period as ISO 8601), full advisory text,
 * declared service errors, and format() fidelity and fencing.
 * @module tests/mcp-server/tools/get-advisory.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAdvisory } from '@/mcp-server/tools/definitions/get-advisory.tool.js';
import { getAdvisoryService } from '@/services/advisory/advisory-service.js';
import {
  advisoryUrl,
  contentText,
  createClock,
  errorOf,
  hangUntilAborted,
  htmlResponse,
  installServices,
  readFixture,
  recoveryHint,
} from '../../helpers/faa-fakes.js';
import { withLadder } from '../../helpers/feed-failures.js';

const GDP_URL = advisoryUrl(3, '09302026');

let harness: ReturnType<typeof createFetchMock>;
let services: { dispose: () => void };

function setup(pages: Record<string, () => Response | Promise<Response>>): void {
  harness = createFetchMock(Object.entries(pages).map(([match, respond]) => ({ match, respond })));
  services = installServices({ fetch: harness.fetch, now: createClock().now });
}

const run = (input: Record<string, unknown>) => runToolContract(getAdvisory, input as never);
const structured = (result: Awaited<ReturnType<typeof run>>) =>
  result.structuredContent as Record<string, unknown>;

/** An advisory page: `title`, the `text` block, then any label/value `cells` rows. */
const advisoryPage = (
  text: string,
  title = 'ATCSCC&nbsp;ADVZY&nbsp;003&nbsp;SEA/ZSE&nbsp;09/30/2026&nbsp;CDM GROUND DELAY PROGRAM',
  cells = '',
) =>
  `<html><body><TABLE><TR><TH class=header>${title}</TH></TR><TR><TD class=val><PRE>${text}</PRE></TD></TR>${cells}</TABLE></body></html>`;

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
  setup({ [GDP_URL]: () => htmlResponse(readFixture('advisory-gdp.page')) });
});
afterEach(() => {
  services.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('input', () => {
  const parse = (input: Record<string, unknown>) => getAdvisory.input.safeParse(input);

  it.each([
    [3, 3],
    ['3', 3],
    ['082', 82],
    ['ADVZY 082', 82],
    ['advzy082', 82],
    ['  ADVZY 12  ', 12],
    [999, 999],
  ])('reads advisory_number %j as %j', (input, expected) => {
    const parsed = parse({ advisory_number: input, date: '2026-09-30' });
    expect(parsed.success && parsed.data.advisory_number).toBe(expected);
  });

  it.each([
    ['zero', 0],
    ['1000', 1000],
    ['a negative number', -3],
    ['a fraction', 2.5],
    ['a non-numeric string', 'ADVZY abc'],
    ['a blank string', ''],
    ['null', null],
    ['missing', undefined],
  ])('rejects advisory_number %s', (_label, value) => {
    expect(parse({ advisory_number: value, date: '2026-09-30' }).success).toBe(false);
  });

  it.each([
    ['2026-09-30', '2026-09-30'],
    ['09/30/2026', '2026-09-30'],
    ['9/30/2026', '2026-09-30'],
    ['9/3/2026', '2026-09-03'],
    ['  2026-09-30 ', '2026-09-30'],
  ])('reads date %j as %j', (input, expected) => {
    const parsed = parse({ advisory_number: 3, date: input });
    expect(parsed.success && parsed.data.date).toBe(expected);
  });

  it.each([
    ['an impossible date', '2026-02-30'],
    ['09302026', '09302026'],
    ['a two-digit year', '09/30/26'],
    ['a blank string', ''],
    ['a number', 20260930],
    ['missing', undefined],
  ])('rejects date %s', (_label, value) => {
    expect(parse({ advisory_number: 3, date: value }).success).toBe(false);
  });

  it('advertises date as a required ISO date string', () => {
    const schema = z.toJSONSchema(getAdvisory.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };

    expect(schema.required).toContain('date');
    expect(schema.properties.date).toEqual({
      description:
        'UTC date the advisory was issued, YYYY-MM-DD: date from the same faa_delays_list_advisories row or advisory reference. MM/DD/YYYY, as advisory titles print it, and M/D/YYYY are also accepted.',
      format: 'date',
      pattern:
        '^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))$',
      type: 'string',
    });
  });

  it('rejects invalid input on the wire as InvalidParams', async () => {
    const result = await run({ advisory_number: 3, date: '2026-13-01' });
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(harness.calls).toHaveLength(0);
  });

  it('names the accepted date forms when a date is malformed', async () => {
    const result = await run({ advisory_number: 3, date: '30-09-2026' });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(contentText(result)).toContain('YYYY-MM-DD');
    expect(contentText(result)).toContain('M/D/YYYY');
  });

  describe('latest date', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-30T23:30:00Z'));
    });

    it.each([
      ['today (UTC)', '2026-09-30'],
      ['tomorrow (UTC), for a caller whose clock runs ahead of UTC', '2026-10-01'],
      ['an old date', '2004-06-15'],
    ])('accepts %s', (_label, date) => {
      expect(parse({ advisory_number: 3, date }).success).toBe(true);
    });

    it.each([
      ['the day after tomorrow (UTC)', '2026-10-02'],
      ['a far-future date', '9999-12-31'],
      ['a far-future date as MM/DD/YYYY', '12/31/9999'],
    ])('rejects %s before any upstream request', async (_label, date) => {
      const result = await run({ advisory_number: 3, date });

      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(errorOf(result).data?.issues).toHaveLength(1);
      expect(contentText(result)).toContain('later than tomorrow');
      expect(harness.calls).toHaveLength(0);
    });

    it('reports a malformed date once, not also as a date past tomorrow', async () => {
      const result = await run({ advisory_number: 3, date: '2026-13-01' });
      expect(errorOf(result).data?.issues).toHaveLength(1);
      expect(contentText(result)).not.toContain('later than tomorrow');
    });
  });
});

describe('found advisory', () => {
  it('returns the parsed advisory with the server-built url', async () => {
    const result = await run({ advisory_number: 3, date: '2026-09-30' });

    expect(result.isError).toBeFalsy();
    expect(structured(result)).toMatchObject({
      advisoryNumber: 3,
      controlElement: 'SEA/ZSE',
      date: '2026-09-30',
      effectiveEnd: '2026-09-30T06:59:00Z',
      effectiveStart: '2026-09-30T00:16:00Z',
      effectiveTime: '300016-300659',
      found: true,
      sentAt: '2026-09-30T00:17:00Z',
      subject: 'CDM GROUND DELAY PROGRAM',
      title: 'ATCSCC ADVZY 003 SEA/ZSE 09/30/2026 CDM GROUND DELAY PROGRAM',
      url: GDP_URL,
    });
    expect(structured(result).text).toContain('PROGRAM RATE: 38/36/36/36/36');
    expect(structured(result)).not.toHaveProperty('guidance');
    expect(structured(result)).not.toHaveProperty('truncated');
  });

  it('fetches only the constant-host URL built from validated inputs', async () => {
    await run({ advisory_number: 'ADVZY 003', date: '09/30/2026' });
    expect(harness.calls.map((call) => call.request.url)).toEqual([GDP_URL]);
  });

  it('serves a repeat call from cache', async () => {
    await run({ advisory_number: 3, date: '2026-09-30' });
    await run({ advisory_number: 3, date: '2026-09-30' });
    expect(harness.calls).toHaveLength(1);
  });

  it('omits fields the page does not carry', async () => {
    services.dispose();
    setup({
      [advisoryUrl(9, '10012026')]: () =>
        htmlResponse(advisoryPage('BODY ONLY', 'NAV CANADA&nbsp;ADVISORY')),
    });

    const data = structured(await run({ advisory_number: 9, date: '2026-10-01' }));

    expect(data).toMatchObject({ found: true, text: 'BODY ONLY', title: 'NAV CANADA ADVISORY' });
    for (const key of [
      'controlElement',
      'subject',
      'effectiveTime',
      'effectiveStart',
      'effectiveEnd',
      'sentAt',
    ]) {
      expect(data).not.toHaveProperty(key);
    }
  });

  it('labels the notice separately from the cancellation period in the FAA text', async () => {
    services.dispose();
    const text = 'GS CNX PERIOD: 03/1803Z - 03/1943Z';
    setup({
      [advisoryUrl(62, '12032026')]: () =>
        htmlResponse(
          advisoryPage(
            text,
            'ATCSCC ADVZY 062 TEB/ZNY 12/03/2026 CDM GROUND STOP CNX',
            '<TR><TD class=nam>EFFECTIVE TIME:</TD><TD class=val>031807-032043</TD></TR>',
          ),
        ),
    });

    const result = await run({ advisory_number: 62, date: '2026-12-03' });
    expect(structured(result)).toMatchObject({
      effectiveTime: '031807-032043',
      effectiveStart: '2026-12-03T18:07:00Z',
      effectiveEnd: '2026-12-03T20:43:00Z',
      text,
    });
    expect(contentText(result)).toContain('**Advisory effective:** 031807-032043');
    expect(contentText(result)).toContain(text);
  });

  it('returns a GDP dated 2026-11-02 with its effective period and signature in ISO 8601, on both surfaces', async () => {
    services.dispose();
    setup({
      [advisoryUrl(117, '11022026')]: () =>
        htmlResponse(
          advisoryPage(
            'CTL ELEMENT: MIA',
            'ATCSCC&nbsp;ADVZY&nbsp;117&nbsp;MIA/ZMA&nbsp;11/02/2026&nbsp;CDM GROUND DELAY PROGRAM',
            '<TR><TD class=nam>EFFECTIVE TIME:</TD><TD class=val>022356-030459</TD></TR><TR><TD class=nam>SIGNATURE:</TD><TD class=val>26/11/02 23:58&nbsp;</TD></TR>',
          ),
        ),
    });

    const result = await run({ advisory_number: 117, date: '2026-11-02' });

    expect(result.isError).toBeFalsy();
    expect(structured(result)).toMatchObject({
      effectiveEnd: '2026-11-03T04:59:00Z',
      effectiveStart: '2026-11-02T23:56:00Z',
      effectiveTime: '022356-030459',
      sentAt: '2026-11-02T23:58:00Z',
    });
    expect(contentText(result)).toContain(
      '**Advisory effective:** 022356-030459 (2026-11-02T23:56:00Z to 2026-11-03T04:59:00Z) · **Sent:** 2026-11-02T23:58:00Z',
    );
  });

  it('keeps an effective time it cannot resolve as printed, and leaves out a signature with no real minute', async () => {
    services.dispose();
    setup({
      [advisoryUrl(117, '11022026')]: () =>
        htmlResponse(
          advisoryPage(
            'CTL ELEMENT: MIA',
            'ATCSCC&nbsp;ADVZY&nbsp;117&nbsp;MIA/ZMA&nbsp;11/02/2026&nbsp;CDM GROUND DELAY PROGRAM',
            '<TR><TD class=nam>EFFECTIVE TIME:</TD><TD class=val>022400-030459</TD></TR><TR><TD class=nam>SIGNATURE:</TD><TD class=val>26/02/30 12:00&nbsp;</TD></TR>',
          ),
        ),
    });

    const result = await run({ advisory_number: 117, date: '2026-11-02' });
    const data = structured(result);

    expect(data.effectiveTime).toBe('022400-030459');
    for (const key of ['effectiveStart', 'effectiveEnd', 'sentAt']) {
      expect(data).not.toHaveProperty(key);
    }
    const text = contentText(result);
    expect(text).toContain(
      '**Subject:** CDM GROUND DELAY PROGRAM\n**Advisory effective:** 022400-030459\n',
    );
    expect(text).not.toContain('**Sent:**');
  });

  it('returns a labelled-cell advisory exactly, on both surfaces', async () => {
    const text = readFixture('advisory-gdp.page')
      .split('<PRE>')[1]
      ?.split('&nbsp;</PRE>')[0] as string;
    const header = [
      '## ATCSCC advisory 3 · 2026-09-30',
      `**Found:** yes · **URL:** ${GDP_URL}`,
      '**Title:** ATCSCC ADVZY 003 SEA/ZSE 09/30/2026 CDM GROUND DELAY PROGRAM',
      '**Control element:** SEA/ZSE · **Subject:** CDM GROUND DELAY PROGRAM',
      '**Advisory effective:** 300016-300659 (2026-09-30T00:16:00Z to 2026-09-30T06:59:00Z) · **Sent:** 2026-09-30T00:17:00Z',
    ].join('\n');

    expect(await run({ advisory_number: 3, date: '2026-09-30' })).toEqual({
      content: [{ type: 'text', text: `${header}\n\n\`\`\`text\n${text}\n\`\`\`` }],
      structuredContent: {
        advisoryNumber: 3,
        controlElement: 'SEA/ZSE',
        date: '2026-09-30',
        effectiveEnd: '2026-09-30T06:59:00Z',
        effectiveStart: '2026-09-30T00:16:00Z',
        effectiveTime: '300016-300659',
        found: true,
        sentAt: '2026-09-30T00:17:00Z',
        subject: 'CDM GROUND DELAY PROGRAM',
        text,
        title: 'ATCSCC ADVZY 003 SEA/ZSE 09/30/2026 CDM GROUND DELAY PROGRAM',
        url: GDP_URL,
      },
    });
    expect(text).toMatch(/^CTL ELEMENT: SEA\n[\s\S]+ CONSTRAINTS TO AVOID GROUND STOP POSTURE\.$/);
  });

  it('renders an operations plan with the effective time and signature from its last lines', async () => {
    services.dispose();
    setup({
      [advisoryUrl(82, '09292026')]: () => htmlResponse(readFixture('advisory-ops-plan.page')),
    });

    const result = await run({ advisory_number: 82, date: '2026-09-29' });

    expect(structured(result)).toMatchObject({
      effectiveEnd: '2026-09-30T11:59:00Z',
      effectiveStart: '2026-09-29T23:53:00Z',
      effectiveTime: '292353-301159',
      sentAt: '2026-09-29T23:53:00Z',
    });
    expect(contentText(result)).toContain(
      '**Control element:** DCC · **Subject:** OPERATIONS PLAN\n**Advisory effective:** 292353-301159 (2026-09-29T23:53:00Z to 2026-09-30T11:59:00Z) · **Sent:** 2026-09-29T23:53:00Z\n',
    );
    expect(structured(result).text).toContain('26/09/29 23:53  DCCOPS.lxstn35');
  });

  it('reads a control element that holds spaces', async () => {
    services.dispose();
    setup({
      [advisoryUrl(127, '10012026')]: () =>
        htmlResponse(
          advisoryPage(
            'TEXT',
            'ATCSCC&nbsp;ADVZY&nbsp;127&nbsp;EWR AND SATS/ZNY&nbsp;10/01/2026&nbsp;EWR AND SATS AIRPORT ARRIVAL DELAYS',
          ),
        ),
    });

    const result = await run({ advisory_number: 127, date: '2026-10-01' });

    expect(structured(result)).toMatchObject({
      controlElement: 'EWR AND SATS/ZNY',
      subject: 'EWR AND SATS AIRPORT ARRIVAL DELAYS',
    });
    expect(contentText(result)).toContain(
      '**Control element:** EWR AND SATS/ZNY · **Subject:** EWR AND SATS AIRPORT ARRIVAL DELAYS',
    );
  });
});

describe('miss', () => {
  beforeEach(() => {
    services.dispose();
    setup({
      [advisoryUrl(999, '09302026')]: () => htmlResponse(readFixture('advisory-miss.page')),
    });
  });

  it('returns found: false with guidance, not an error', async () => {
    const result = await run({ advisory_number: 999, date: '2026-09-30' });

    expect(result.isError).toBeFalsy();
    expect(structured(result)).toEqual({
      advisoryNumber: 999,
      date: '2026-09-30',
      found: false,
      guidance:
        'No ATCSCC advisory 999 exists for 2026-09-30 (UTC). Call faa_delays_list_advisories with date 2026-09-30 for the advisories issued that day and their numbers, which restart at 1 each UTC day.',
      url: advisoryUrl(999, '09302026'),
    });
  });

  it('renders the guidance and no text block', async () => {
    const text = contentText(await run({ advisory_number: 999, date: '2026-09-30' }));
    expect(text).toContain('**Found:** no');
    expect(text).toContain('No ATCSCC advisory 999 exists for 2026-09-30 (UTC).');
    expect(text).not.toContain('```');
  });
});

describe('long advisory text', () => {
  it.each([50_000, 60_000])(
    'returns all %i characters on both response surfaces',
    async (length) => {
      const ending = 'END OF ADVISORY';
      const body = `${'X'.repeat(length - ending.length)}${ending}`;
      services.dispose();
      setup({ [GDP_URL]: () => htmlResponse(advisoryPage(body)) });

      const result = await run({ advisory_number: 3, date: '2026-09-30' });
      const data = structured(result);

      expect(data.text).toHaveLength(length);
      expect(data.text).toBe(body);
      for (const key of ['truncated', 'shown', 'cap', 'totalChars', 'notice']) {
        expect(data).not.toHaveProperty(key);
      }
      const rendered = new MarkdownIt('commonmark').parse(contentText(result), {});
      expect(rendered.at(-1)).toMatchObject({ type: 'fence', content: `${body}\n` });
    },
  );
});

describe('declared service errors', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  const cases = [
    {
      code: JsonRpcErrorCode.ServiceUnavailable,
      label: 'a titled placeholder page',
      reason: 'advisory_service_unavailable',
      respond: () => htmlResponse(advisoryPage('No message.')),
    },
    {
      code: JsonRpcErrorCode.ServiceUnavailable,
      label: 'HTTP 503',
      reason: 'advisory_service_unavailable',
      respond: () => new Response('down', { status: 503 }),
    },
    {
      code: JsonRpcErrorCode.ServiceUnavailable,
      label: 'an error page with no advisory marker',
      reason: 'advisory_service_unavailable',
      respond: () => htmlResponse(readFixture('advisory-error.page')),
    },
    {
      code: JsonRpcErrorCode.SerializationError,
      label: 'HTTP 404',
      reason: 'advisory_contract_changed',
      respond: () => new Response('gone', { status: 404 }),
    },
    {
      code: JsonRpcErrorCode.SerializationError,
      label: 'a title with no text block',
      reason: 'advisory_contract_changed',
      respond: () => htmlResponse('<TH class=header>ATCSCC ADVZY 003 SEA/ZSE 09/30/2026 GDP</TH>'),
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
    setup({ [GDP_URL]: respond as never });

    const result = await withLadder(() => run({ advisory_number: 3, date: '2026-09-30' }));

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(code);
    expect(error.data?.reason).toBe(reason);
    const declared = getAdvisory.errors?.find((entry) => entry.reason === reason);
    expect(recoveryHint(error)).toBe(declared?.recovery);
    expect(contentText(result)).toContain(`reason ${reason}`);
    expect(contentText(result)).toContain(declared?.recovery);
  });

  it('exposes the server-built url on advisory_contract_changed', async () => {
    services.dispose();
    setup({ [GDP_URL]: () => new Response('gone', { status: 404 }) });

    const result = await withLadder(() => run({ advisory_number: 3, date: '2026-09-30' }));

    expect(errorOf(result).data?.url).toBe(GDP_URL);
  });

  it('carries pacer_shed with retryAfter', async () => {
    vi.spyOn(getAdvisoryService(), 'getAdvisory').mockRejectedValue(
      rateLimited('queue full', { reason: 'pacer_shed', retryAfter: 6 }),
    );

    const result = await run({ advisory_number: 3, date: '2026-09-30' });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'pacer_shed', retryAfter: 6 },
    });
  });

  it('reports a cancelled caller as RequestCancelled', async () => {
    vi.useRealTimers();
    services.dispose();
    setup({ [GDP_URL]: hangUntilAborted as never });
    const controller = new AbortController();

    const pending = runToolContract(
      getAdvisory,
      { advisory_number: 3, date: '2026-09-30' },
      { context: { signal: controller.signal } },
    );
    controller.abort(new Error('client cancelled'));

    expect(errorOf(await pending).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });
});

describe('format', () => {
  it('preserves FAA tab stops on both surfaces and removes bidi controls only in the fence', async () => {
    const line = 'BACKUP:\t\t11/30/26\t0226Z-0709Z';
    services.dispose();
    setup({ [GDP_URL]: () => htmlResponse(advisoryPage(`${line}\u202e\nC\u2066`)) });
    const result = await run({ advisory_number: 3, date: '2026-09-30' });
    expect(structured(result).text).toBe(`${line}\u202e\nC\u2066`);
    const rendered = new MarkdownIt('commonmark').parse(contentText(result), {});
    expect(rendered.at(-1)).toMatchObject({ type: 'fence', content: `${line}\nC\n` });
  });
  it('carries the same data as structuredContent', async () => {
    const result = await run({ advisory_number: 3, date: '2026-09-30' });
    const text = contentText(result);

    expect(text).toContain('## ATCSCC advisory 3 · 2026-09-30');
    expect(text).toContain(`**Found:** yes · **URL:** ${GDP_URL}`);
    expect(text).toContain(
      '**Title:** ATCSCC ADVZY 003 SEA/ZSE 09/30/2026 CDM GROUND DELAY PROGRAM',
    );
    expect(text).toContain('**Control element:** SEA/ZSE · **Subject:** CDM GROUND DELAY PROGRAM');
    expect(text).toContain(
      `**Advisory effective:** 300016-300659 (${structured(result).effectiveStart} to ${structured(result).effectiveEnd}) · **Sent:** ${structured(result).sentAt}`,
    );
    expect(text).toContain('```text\nCTL ELEMENT: SEA');
    expect(text).toContain(structured(result).text as string);
  });

  it('fences with a run longer than any backtick run in the body', async () => {
    services.dispose();
    setup({ [GDP_URL]: () => htmlResponse(advisoryPage('before ```` after\n```\nend')) });

    const text = contentText(await run({ advisory_number: 3, date: '2026-09-30' }));

    expect(text).toContain('`````text\nbefore ```` after');
    expect(text.trimEnd().endsWith('\n`````')).toBe(true);
  });

  it('flattens CR/LF/TAB in inline slots but leaves the fenced text verbatim', async () => {
    services.dispose();
    setup({
      [GDP_URL]: () =>
        htmlResponse(
          `<TH class=header>ATCSCC ADVZY 003 SEA/ZSE 09/30/2026 GDP\r\n## Title injection</TH><PRE>LINE 1\r\n## Body</PRE><TD class=nam>EFFECTIVE TIME:</TD><TD class=val>300016\r\n## Time injection</TD>`,
        ),
    });

    const lines = contentText(await run({ advisory_number: 3, date: '2026-09-30' })).split('\n');

    expect(lines.some((line) => line.startsWith('## Title injection'))).toBe(false);
    expect(lines.some((line) => line.startsWith('## Time injection'))).toBe(false);
    expect(lines).toContain('## Body');
  });

  it('renders link, image, and HTML syntax in inline slots as text and drops control characters', async () => {
    services.dispose();
    setup({
      [GDP_URL]: () =>
        htmlResponse(
          `<TH class=header>ATCSCC ADVZY 003 SEA/ZSE 09/30/2026 ![x](https://evil.example/p?q=1) &lt;img src=x onerror=alert(1)&gt; &#27;[2J &#x202E;GDP</TH><PRE>BODY</PRE><TD class=nam>EFFECTIVE TIME:</TD><TD class=val>[here](https://evil.example)\u{1B}[31m\u{202E}</TD>`,
        ),
    });

    const result = await run({ advisory_number: 3, date: '2026-09-30' });
    const text = contentText(result);

    expect(text).toContain(
      '**Subject:** !\\[x\\](https://evil.example/p?q=1) \\<img src=x onerror=alert(1)> \\&#27;\\[2J \\&#x202E;GDP',
    );
    expect(text).toContain('**Advisory effective:** \\[here\\](https://evil.example)\\[31m');
    expect(text).not.toMatch(/(?<!\\)[[\]<]/);
    expect(text).not.toMatch(/[\u{1B}\u{202E}]/u);
    expect(structured(result)).toMatchObject({
      effectiveTime: '[here](https://evil.example)\u{1B}[31m\u{202E}',
      subject: '![x](https://evil.example/p?q=1) <img src=x onerror=alert(1)> &#27;[2J &#x202E;GDP',
    });
  });
});
