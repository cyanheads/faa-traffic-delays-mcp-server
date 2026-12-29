/**
 * @fileoverview faa_delays_get_advisory — the full text of one ATCSCC advisory by number and UTC
 * date: program rate, delay assignment mode, scope, comments, and the operations plan's active
 * constraints, which the status feed omits. A number the database does not hold for that date
 * returns `found: false` with guidance rather than an error.
 * @module mcp-server/tools/definitions/get-advisory
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { buildAdvisoryUrl, MAX_ADVISORY_NUMBER } from '@/services/advisory/advisory-ref.js';
import { getAdvisoryService } from '@/services/advisory/advisory-service.js';
import { AdvisoryDateSchema, normalizeDate } from '../advisory-date.js';
import { fenced, inline } from '../format-helpers.js';

/** `"ADVZY 082"` / `"082"` → `82`; any other value passes through to the schema unchanged. */
function stripAdvzy(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const digits = value
    .trim()
    .replace(/^ADVZY/i, '')
    .trim();
  return /^\d+$/.test(digits) ? Number.parseInt(digits, 10) : value;
}

export const getAdvisory = tool('faa_delays_get_advisory', {
  title: 'Get ATCSCC Advisory',
  description:
    "Get the full text of one ATCSCC advisory by its number and UTC date. Use the number and date from the same faa_delays_list_advisories row for a single date or a range. The advisory reference that faa_delays_list_active_events and faa_delays_get_airport_status return on program rows and faa_delays_get_operations_plan returns for the plan names one directly. Advisory text carries what the status feed omits: program rate by hour, delay assignment mode, scope, comments, and the operations plan's active constraints and runway closures. Advisory numbers restart at 1 each UTC day, and older advisories remain available.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    advisory_number: z
      .preprocess(stripAdvzy, z.number().int().min(1).max(MAX_ADVISORY_NUMBER))
      .describe(
        'ATCSCC advisory number, 1–999: number from a faa_delays_list_advisories row, or advisory.number from an advisory reference on faa_delays_list_active_events, faa_delays_get_airport_status, or faa_delays_get_operations_plan. The printed forms "ADVZY 082" and "082" are also accepted.',
      ),
    date: z
      .preprocess(normalizeDate, AdvisoryDateSchema)
      .describe(
        'UTC date the advisory was issued, YYYY-MM-DD: date from the same faa_delays_list_advisories row or advisory reference. MM/DD/YYYY, as advisory titles print it, and M/D/YYYY are also accepted.',
      ),
  }),
  inputAliases: { number: 'advisory_number' },
  output: z.object({
    found: z
      .boolean()
      .describe('Whether the FAA advisories database holds this advisory number on this UTC date.'),
    advisoryNumber: z.number().int().describe('The advisory number read.'),
    date: z.string().describe('The advisory UTC date read, YYYY-MM-DD.'),
    url: z
      .string()
      .describe('Server-built advisory URL this tool read; it also opens in a browser.'),
    title: z
      .string()
      .optional()
      .describe(
        'Advisory title line as the FAA prints it (FAA-authored), e.g. ATCSCC ADVZY 082 DCC 09/29/2026 OPERATIONS PLAN.',
      ),
    controlElement: z
      .string()
      .optional()
      .describe(
        'Airport/ARTCC pair or facility the advisory concerns, parsed from the title (SEA/ZSE, DCC); absent when the title has another form.',
      ),
    subject: z
      .string()
      .optional()
      .describe(
        'Advisory subject parsed from the title (CDM GROUND DELAY PROGRAM, OPERATIONS PLAN); absent when the title has another form.',
      ),
    effectiveTime: z
      .string()
      .optional()
      .describe(
        'How long the advisory notice stands, printed as DDHHMM-DDHHMM UTC (day of month, hour, minute). For program hours, read the GROUND STOP PERIOD, CUMULATIVE PROGRAM PERIOD or CNX PERIOD line in text when present.',
      ),
    effectiveStart: z
      .string()
      .optional()
      .describe(
        'Start of the advisory notice in ISO 8601 UTC. Uses the date nearest the advisory date with the printed start day of month (previous, same, or next month). Absent when the printed period cannot be resolved.',
      ),
    effectiveEnd: z
      .string()
      .optional()
      .describe(
        'End of the advisory notice in ISO 8601 UTC. On a cancellation this does not establish when the program ended. Uses the first date at or after effectiveStart with the printed end day of month, in its month or the next. Present with effectiveStart.',
      ),
    sentAt: z
      .string()
      .optional()
      .describe(
        'When the advisory was signed, ISO 8601 UTC, which can differ from the first send in faa_delays_list_advisories when a notice was resent. Absent when the page prints no signature or it names no real minute.',
      ),
    text: z.string().optional().describe('Full advisory text (FAA-authored).'),
    guidance: z
      .string()
      .optional()
      .describe('Present when found is false: where to get a valid advisory number and date.'),
  }),
  errors: [
    {
      reason: 'advisory_service_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'FAA advisories database unreachable, 5xx, an attempt timeout, an error page, or placeholder text after retries',
      recovery:
        'The FAA advisory is temporarily unavailable. Call faa_delays_get_advisory again in about a minute.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "The advisories host returned 429 after retries, or this server's queue to it would wait past 10 s while backing off from that host's 429",
      recovery:
        "The FAA advisories database is limiting request rate; wait the retryAfter interval in this error's data (about a minute when it carries none), then call faa_delays_get_advisory again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The 20 s retry budget ran out',
      recovery:
        'The FAA advisories database is responding slowly; call faa_delays_get_advisory again in about a minute.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'pacer_shed',
      code: JsonRpcErrorCode.RateLimited,
      when: "This server's queue to the advisories host would wait past 10 s with no 429 backoff in effect",
      recovery:
        "This server is pacing its requests to the FAA; wait the retryAfter seconds in this error's data, then call faa_delays_get_advisory again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'advisory_contract_changed',
      code: JsonRpcErrorCode.SerializationError,
      when: 'Advisory page found (title present) but its text block is missing, or the path returned 404/410',
      recovery:
        "The FAA changed the advisory page layout, so retrying will not help; faa_delays_get_airport_status and faa_delays_list_active_events still report each program's reason, times, and delays, and the advisory opens in a browser at the url in this error's data.",
      retryable: false,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { advisory_number: advisoryNumber, date } = input;
    const page = await getAdvisoryService().getAdvisory(advisoryNumber, date, ctx);
    const url = buildAdvisoryUrl(advisoryNumber, date);

    if (!page.found) {
      ctx.log.info('Advisory not found', { advisoryNumber, date });
      return {
        found: false,
        advisoryNumber,
        date,
        url,
        guidance: `No ATCSCC advisory ${advisoryNumber} exists for ${date} (UTC). Call faa_delays_list_advisories with date ${date} for the advisories issued that day and their numbers, which restart at 1 each UTC day.`,
      };
    }

    ctx.log.info('Advisory read', { advisoryNumber, date, subject: page.subject });
    return {
      found: true,
      advisoryNumber,
      date,
      url,
      ...(page.title && { title: page.title }),
      ...(page.controlElement && { controlElement: page.controlElement }),
      ...(page.subject && { subject: page.subject }),
      ...(page.effectiveTime && { effectiveTime: page.effectiveTime }),
      ...(page.effectiveStart && { effectiveStart: page.effectiveStart }),
      ...(page.effectiveEnd && { effectiveEnd: page.effectiveEnd }),
      ...(page.sentAt && { sentAt: page.sentAt }),
      ...(page.text && { text: page.text }),
    };
  },

  format: (result) => {
    const lines = [
      `## ATCSCC advisory ${result.advisoryNumber} · ${result.date}`,
      `**Found:** ${result.found ? 'yes' : 'no'} · **URL:** ${result.url}`,
    ];
    if (result.title) lines.push(`**Title:** ${inline(result.title)}`);
    const parsed = [
      result.controlElement && `**Control element:** ${inline(result.controlElement)}`,
      result.subject && `**Subject:** ${inline(result.subject)}`,
    ].filter(Boolean);
    if (parsed.length > 0) lines.push(parsed.join(' · '));
    const period =
      result.effectiveStart && result.effectiveEnd
        ? ` (${result.effectiveStart} to ${result.effectiveEnd})`
        : '';
    const times = [
      result.effectiveTime && `**Advisory effective:** ${inline(result.effectiveTime)}${period}`,
      result.sentAt && `**Sent:** ${result.sentAt}`,
    ].filter(Boolean);
    if (times.length > 0) lines.push(times.join(' · '));
    if (result.text) lines.push('', fenced(result.text));
    if (result.guidance) lines.push('', result.guidance);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
