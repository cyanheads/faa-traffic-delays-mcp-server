/**
 * @fileoverview faa_delays_list_advisories — the ATCSCC advisories issued over UTC dates, newest
 * first, from the advisories database's per-date index: number, control element, subject, further
 * title lines, and send time per row. Categories narrow the index the FAA returns; a control
 * element or a text query filters it here, and limit and offset page the result. Each row's
 * number and date open the full text with faa_delays_get_advisory.
 * @module mcp-server/tools/definitions/list-advisories
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { ADVISORY_CATEGORIES, type AdvisoryCategory } from '@/services/advisory/advisory-ref.js';
import { resolveAirportCode } from '@/services/airport-directory/airport-directory.js';
import { AdvisoryDateSchema, normalizeDate } from '../advisory-date.js';
import { foldQuery, searchAdvisories } from '../advisory-search.js';
import { blockquote, inline, normalizeInline } from '../format-helpers.js';
import { normalizeFilter } from '../normalize-filter.js';

const AdvisoryCategorySchema = z
  .enum(ADVISORY_CATEGORIES)
  .describe('ATCSCC advisory index category.');

const DAY_MS = 86_400_000;
const MAX_DAYS = 20;

/** Blank form fields leave the date unset. */
function normalizeOptionalDate(value: unknown): unknown {
  const normalized = normalizeDate(value);
  return normalized === '' || normalized === null ? undefined : normalized;
}

const OptionalDate = z.preprocess(normalizeOptionalDate, AdvisoryDateSchema.optional());

/** Trimmed and uppercased; a blank or null value is unset. */
function normalizeControlElement(value: unknown): unknown {
  if (value === null) return;
  return typeof value === 'string' ? value.trim().toUpperCase() || undefined : value;
}

const AdvisoryRowSchema = z
  .object({
    number: z
      .number()
      .int()
      .describe(
        'ATCSCC advisory number; pass it as advisory_number to faa_delays_get_advisory for the full text.',
      ),
    date: z
      .string()
      .describe('Advisory UTC date, YYYY-MM-DD; pass it as date to faa_delays_get_advisory.'),
    controlElement: z
      .string()
      .optional()
      .describe(
        'Airport/ARTCC pair or facility the advisory concerns, as the FAA lists it (BOS/ZBW, DCC for national advisories); absent when the index lists none.',
      ),
    subject: z
      .string()
      .optional()
      .describe(
        'First line of the brief title (FAA-authored) without its ATCSCC ADVZY prefix, e.g. CDM PROPOSED GROUND DELAY PROGRAM or ROUTE RQD /FL.',
      ),
    details: z
      .array(z.string())
      .optional()
      .describe(
        "Further brief-title lines (FAA-authored): a reroute's or flow constrained area's name, constrained area, and valid period.",
      ),
    sentAt: z.string().optional().describe('Earliest known send time in the index, ISO 8601 UTC.'),
    resentAt: z
      .array(z.string())
      .optional()
      .describe('Distinct later sends of the same advisory in ascending order, ISO 8601 UTC.'),
  })
  .describe('One advisory from the index.');

export const listAdvisories = tool('faa_delays_list_advisories', {
  title: 'List ATCSCC Advisories',
  description:
    'List ATCSCC advisories for one UTC date (default today) or up to 20 consecutive UTC dates, newest first. Includes ground stops and ground delay programs as proposed, issued, revised or canceled, required reroutes, flow constrained areas, operations plans and CDM compression advisories, including past dates absent from NAS Status. Each row gives the number, control element, subject, any further title lines and send time. Pass its number and date to faa_delays_get_advisory for the full text. Combine categories, control_element and query before limit and offset paging across dates. Query searches index fields and the first nonblank line of reroute cancellations. Partial totals count only known matches. Restart at offset 0 if coverage changes.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z
    .object({
      date: OptionalDate.describe(
        'Single UTC date, YYYY-MM-DD, MM/DD/YYYY or M/D/YYYY, no later than tomorrow. Omit all dates for today.',
      ),
      start_date: OptionalDate.describe(
        'First UTC date inclusive, in the same formats as date. Supply with end_date instead of date for up to 20 days.',
      ),
      end_date: OptionalDate.describe(
        'Last UTC date inclusive, in the same formats as date, no later than tomorrow. Requires start_date.',
      ),
      categories: z
        .preprocess(
          (value) => normalizeFilter(value, ADVISORY_CATEGORIES),
          z.array(AdvisoryCategorySchema).optional(),
        )
        .describe(
          'Only advisories the FAA files under these categories: ground_stop, ground_delay_program, airspace_flow_program, ctop, route, other (flow constrained areas and operations plans file under other). Also accepts gs, gdp, afp, spelled-out names such as "ground stop", and a comma-separated string; case-insensitive. Omit for every advisory, including CDM compression advisories, which the FAA files under no category.',
        ),
      control_element: z
        .preprocess(normalizeControlElement, z.string().max(64).optional())
        .describe(
          'Only advisories whose control element is this facility or lists it as a part: an airport by FAA identifier (ORD) or ICAO code (KORD), an ARTCC (ZAU), a pair (ORD/ZAU or KORD/ZAU), or DCC for national advisories such as reroutes and the operations plan. Case-insensitive. Airports named only in a subject or details do not match.',
        ),
      query: z
        .preprocess(
          (value) =>
            value === null
              ? undefined
              : typeof value === 'string'
                ? value.trim() || undefined
                : value,
          z
            .string()
            .refine(
              (value) => foldQuery(value).length > 0,
              'Include at least one character other than whitespace and combining marks.',
            )
            .optional(),
        )
        .describe(
          'Literal substring of the control element, subject, any details line, or the first nonblank cancellation line of a REROUTE CANCELLATION (including the route name or FCA prefix). Excludes later remarks. Ignores case and diacritics, treats curly and straight quotes alike, maps en dashes, em dashes and minus signs to hyphens, and collapses whitespace. Omit to disable text filtering.',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .default(50)
        .describe(
          'Advisories per page (default 50). A number can have distinct entries. Follow nextOffset while present.',
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe('Matching advisories to skip, for paging: nextOffset from the previous page.'),
    })
    .superRefine(({ date, start_date, end_date }, ctx) => {
      if (!start_date && !end_date) return;
      if (!start_date || !end_date || date) {
        ctx.addIssue({
          code: 'custom',
          message: 'Supply start_date and end_date together instead of date.',
        });
      } else if (start_date > end_date) {
        ctx.addIssue({ code: 'custom', message: 'start_date must be on or before end_date.' });
      } else if (Date.parse(end_date) - Date.parse(start_date) >= MAX_DAYS * DAY_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `Request at most ${MAX_DAYS} UTC dates, counting both endpoints.`,
        });
      }
    }),
  output: z.object({
    date: z
      .string()
      .describe('Requested UTC date or range end, YYYY-MM-DD. Defaults to today UTC.'),
    startDate: z.string().optional().describe('First requested UTC date, YYYY-MM-DD, for ranges.'),
    endDate: z.string().optional().describe('Last requested UTC date, YYYY-MM-DD, for ranges.'),
    daysRead: z
      .array(z.string())
      .optional()
      .describe('Range dates with a readable index, including empty indexes, newest first.'),
    daysUnavailable: z
      .array(z.string())
      .optional()
      .describe('Range dates whose index was unavailable, newest first.'),
    partial: z
      .boolean()
      .optional()
      .describe(
        'True when missing indexes, skipped rows or unresolved cancellations make the total incomplete.',
      ),
    retryAfter: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Longest known remaining wait in seconds before retrying a partial search. See notice for the cause and recovery.',
      ),
    advisories: z
      .array(AdvisoryRowSchema)
      .describe(
        'Advisories matching the filters across the requested dates, newest first, up to limit starting at offset.',
      ),
    nextOffset: z
      .number()
      .int()
      .optional()
      .describe('offset of the next page; present while matching advisories remain past this one.'),
  }),
  enrichment: {
    appliedQuery: z
      .string()
      .optional()
      .describe(
        'Trimmed text query matched against index fields and reroute cancellation statements, absent when unset.',
      ),
    totalCount: z
      .number()
      .int()
      .describe('Known matching advisories before paging. A lower bound when partial is true.'),
    truncated: z
      .boolean()
      .optional()
      .describe('True when matching advisories remain past this page; absent otherwise.'),
    shown: z
      .number()
      .int()
      .optional()
      .describe('Advisories on this page; present only when more remain.'),
    cap: z
      .number()
      .int()
      .optional()
      .describe('The limit applied; present only when more advisories remain.'),
    appliedCategories: z
      .array(AdvisoryCategorySchema)
      .optional()
      .describe(
        'The categories filter as the server normalized it; absent when omitted, which reads every advisory, uncategorized ones included.',
      ),
    appliedControlElement: z
      .string()
      .optional()
      .describe(
        'The control_element filter as the server matched it: uppercased, each ICAO airport code in it mapped to its FAA identifier (KORD → ORD, KORD/ZAU → ORD/ZAU); absent when omitted.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance on empty results, paging, and incomplete coverage. Unavailable dates and unchecked cancellations are grouped by cause, with retry advice for temporary failures.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: blockquote },
    appliedQuery: { render: (query: string) => `**Query:** ${inline(query)}` },
    // Rendered only when enriched, so never with an absent value.
    appliedCategories: {
      render: (categories: AdvisoryCategory[]) => `**Categories:** ${categories.join(', ')}`,
    },
    appliedControlElement: {
      render: (element: string) => `**Control element:** ${inline(element)}`,
    },
  },
  errors: [
    {
      reason: 'advisory_service_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'FAA advisories database unreachable, 5xx, an attempt timeout, or a page that is not an advisory index (an error page), after retries',
      recovery:
        'The FAA advisories database is temporarily unreachable; call faa_delays_list_advisories again in about a minute.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "The advisories host returned 429 after retries, or this server's queue to it would wait past 10 s while backing off from that host's 429",
      recovery:
        "The FAA advisories database is limiting request rate; wait the retryAfter interval in this error's data (about a minute when it carries none), then call faa_delays_list_advisories again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'No index succeeded before the 20 s per-request retry budget or the 45 s search deadline expired',
      recovery:
        'The FAA advisories database is responding slowly; call faa_delays_list_advisories again in about a minute.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'pacer_shed',
      code: JsonRpcErrorCode.RateLimited,
      when: "This server's queue to the advisories host would wait past 10 s with no 429 backoff in effect",
      recovery:
        "This server is pacing its requests to the FAA; wait the retryAfter seconds in this error's data, then call faa_delays_list_advisories again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'advisory_contract_changed',
      code: JsonRpcErrorCode.SerializationError,
      when: 'Advisory index found (caption present) but no row is readable, or the path returned 404/410',
      recovery:
        "The FAA changed the advisory index layout, so calling faa_delays_list_advisories again will not help; faa_delays_get_advisory still reads one advisory by number and UTC date (numbers restart at 1 each UTC day), and the index opens in a browser at the url in this error's data.",
      retryable: false,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const date = input.end_date ?? input.date ?? new Date().toISOString().slice(0, 10);
    const dates = [date];
    if (input.start_date) {
      const startMs = Date.parse(input.start_date);
      for (let ms = Date.parse(date) - DAY_MS; ms >= startMs; ms -= DAY_MS) {
        dates.push(new Date(ms).toISOString().slice(0, 10));
      }
    }
    const { categories, limit, offset } = input;
    // Each `/`- or space-separated ICAO airport part as its FAA identifier: KORD/ZAU → ORD/ZAU.
    const element = input.control_element?.replace(
      /[^\s/]+/g,
      (part) => resolveAirportCode(part)?.faaId ?? part,
    );

    const { daysRead, daysUnavailable, matching, rowCount, skippedRows, coverage, retryAfter } =
      await searchAdvisories(dates, categories, element, input.query, ctx);
    const partial = Boolean(coverage) || skippedRows > 0;
    const advisories = matching.slice(offset, offset + limit);
    const end = offset + advisories.length;
    const nextOffset = end < matching.length ? end : undefined;

    ctx.enrich.total(matching.length);
    ctx.enrich({
      ...(categories && { appliedCategories: categories }),
      ...(element && { appliedControlElement: element }),
      ...(input.query && { appliedQuery: input.query }),
    });

    const notices: string[] = [];
    const inCategories = categories ? ` in ${categories.join(' or ')}` : '';
    const period = input.start_date ? `${input.start_date} through ${date}` : date;
    if (coverage) {
      notices.push(coverage);
    } else if (partial && (input.start_date || !matching.length)) {
      notices.push('Partial coverage. Restart at offset 0 if coverage changes.');
    } else if (rowCount === 0) {
      notices.push(
        categories
          ? `No ATCSCC advisories${inCategories} were issued on ${period} (UTC). Call faa_delays_list_advisories without categories to list every advisory issued ${input.start_date ? 'in that range' : 'that day'}.`
          : `The FAA advisories database lists no ATCSCC advisories issued on ${period} (UTC).`,
      );
    } else if (input.query && matching.length === 0) {
      notices.push(
        `No advisory${inCategories} issued on ${period} (UTC) matches query ${normalizeInline(input.query)}${element ? ` with control element ${normalizeInline(element)}` : ''}. Call faa_delays_list_advisories without query or broaden the filters.`,
      );
    } else if (element && matching.length === 0) {
      notices.push(
        `No advisory${inCategories} issued on ${period} (UTC) has control element ${normalizeInline(element)}, out of ${rowCount} read. Call faa_delays_list_advisories without control_element to list them.`,
      );
    } else if (offset >= matching.length) {
      notices.push(
        `offset ${offset} is past the last matching advisory (totalCount ${matching.length}). Call faa_delays_list_advisories with an offset below ${matching.length}, or 0 for the first page.`,
      );
    }
    if (skippedRows > 0) {
      notices.push(
        skippedRows === 1
          ? '1 FAA advisory index row could not be read and was skipped.'
          : `${skippedRows} FAA advisory index rows could not be read and were skipped.`,
      );
    }
    if (nextOffset !== undefined) {
      const remaining = matching.length - nextOffset;
      notices.push(
        `${remaining === 1 ? '1 more advisory matches' : `${remaining} more advisories match`}; call faa_delays_list_advisories again with offset ${nextOffset} for the next page.`,
      );
      ctx.enrich.truncated({ shown: advisories.length, cap: limit, guidance: notices.join(' ') });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    ctx.log.info('Advisories listed', { date, shown: advisories.length, total: matching.length });
    return {
      date,
      ...(input.start_date && {
        startDate: input.start_date,
        endDate: date,
        daysRead,
        daysUnavailable,
      }),
      ...(partial && { partial }),
      ...(retryAfter !== undefined && { retryAfter }),
      advisories,
      ...(nextOffset !== undefined && { nextOffset }),
    };
  },

  format: (result) => {
    // Range results carry their last date under both date and endDate. Print it once.
    const heading = ['## ATCSCC advisories'];
    if (result.startDate) heading.push(`${result.startDate} through ${result.endDate}`);
    if (result.date !== result.endDate) heading.push(result.date);
    const lines = [heading.join(' · '), ''];
    if (result.daysRead && result.daysUnavailable) {
      lines.push(
        `**Days read:** ${result.daysRead.join(', ')}`,
        '',
        `**Days unavailable:** ${result.daysUnavailable.join(', ') || 'none'}`,
        '',
      );
    }
    if (result.partial) lines.push('**Partial total** · known matches only.', '');
    if (result.retryAfter !== undefined) lines.push(`Retry after ${result.retryAfter} s.`, '');
    if (!result.partial && result.advisories.length === 0)
      lines.push('No advisories on this page.');
    for (const advisory of result.advisories) {
      const parts = [
        `**ADVZY ${advisory.number}**`,
        ...(result.startDate || advisory.date !== result.date ? [advisory.date] : []),
        advisory.controlElement ? inline(advisory.controlElement) : 'control element not listed',
        ...(advisory.subject ? [inline(advisory.subject)] : []),
        ...(advisory.sentAt ? [`sent ${inline(advisory.sentAt)}`] : []),
        ...(advisory.resentAt ? [`resent ${advisory.resentAt.map(inline).join(', ')}`] : []),
      ];
      lines.push(`- ${parts.join(' · ')}`);
      if (advisory.details) lines.push(`  - Details: ${advisory.details.map(inline).join(' · ')}`);
    }
    if (result.nextOffset !== undefined) lines.push('', `**Next offset:** ${result.nextOffset}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
