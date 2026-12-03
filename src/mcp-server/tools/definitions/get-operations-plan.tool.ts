/**
 * @fileoverview faa_delays_get_operations_plan — the ATCSCC operations plan: terminal and en-route
 * programs the FAA expects later in the day, each with its planned UTC time and stated likelihood,
 * plus planned Airspace Flow Programs and the send time from the plan advisory, and current
 * Command Center announcements.
 * @module mcp-server/tools/definitions/get-operations-plan
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { AdvisoryRef } from '@/services/advisory/advisory-ref.js';
import { getAdvisoryService } from '@/services/advisory/advisory-service.js';
import { getNasStatusService } from '@/services/nas-status/nas-status-service.js';
import { advisoryLine, blockquote, fenced } from '../format-helpers.js';
import { skippedRowsNotice, unreadableSectionsNotice } from '../notices.js';
import { AdvisoryRefSchema, PlannedItemSchema, plannedMeta } from '../schemas.js';

const TerminalPlannedItemSchema = PlannedItemSchema.extend({
  airports: z
    .array(z.string().describe('FAA 3-character airport identifier.'))
    .optional()
    .describe(
      'Airports this item names, in text order: the identifier group before GROUND (SEA/BFI gives SEA and BFI), each a code in the bundled FAA NASR directory, as faa_delays_get_airport_status accepts it. Absent when the item names none the directory lists, such as a metro area or an ARTCC.',
    ),
}).describe('One planned terminal program.');

type TerminalPlannedItem = z.infer<typeof TerminalPlannedItemSchema>;

const ADVISORY_READ_FAILURES: ReadonlySet<unknown> = new Set([
  'advisory_service_unavailable',
  'advisory_contract_changed',
  'upstream_rate_limited',
  'pacer_shed',
  'retry_deadline_exceeded',
]);

const PLANNED_AFP_HEADING = /^AIRSPACE FLOW PROGRAM(?:\(S\)|S)?[ \t]+PLANNED[ \t]*:$/i;
const PLAN_SECTION_HEADING = /^[A-Z][A-Z0-9 /&(),.'_-]*:$/i;
const PLAN_FOOTER =
  /^(?:NEXT PLANNING WEBINAR[ \t]*:|\d{6}-\d{6}$|\d{2}\/\d{2}\/\d{2}[ \t]+\d{2}:\d{2}\b)/i;

/** Reads one section of FAA plan text, using section headings and footer lines as boundaries. */
function readPlannedAirspaceFlowPrograms(text: string): string[] | undefined {
  const lines = text.split(/\r\n?|\n/);
  const heading = lines.findIndex((line) => PLANNED_AFP_HEADING.test(line.trim()));
  if (heading < 0) return undefined;

  const programs: string[] = [];
  for (const line of lines.slice(heading + 1)) {
    const trimmed = line.trim();
    if (PLAN_SECTION_HEADING.test(trimmed) || PLAN_FOOTER.test(trimmed)) break;
    if (trimmed) programs.push(line);
  }
  if (programs.length === 0) return undefined;
  if (programs.some((line) => /^NONE$/i.test(line.trim()))) {
    return programs.length === 1 ? [] : undefined;
  }
  return programs;
}

async function readPlanAdvisory(
  advisory: AdvisoryRef,
  ctx: Context,
): Promise<{ sentAt?: string; airspaceFlowProgramsPlanned?: string[]; advisoryNotices: string[] }> {
  const reference = `ADVZY ${advisory.number} (${advisory.date})`;
  try {
    const page = await getAdvisoryService().getAdvisory(advisory.number, advisory.date, ctx);
    if (!page.found) {
      return {
        advisoryNotices: [
          `Plan send time and planned Airspace Flow Programs are unavailable because the FAA advisories database has no page for ${reference}.`,
        ],
      };
    }
    const airspaceFlowProgramsPlanned =
      page.text === undefined ? undefined : readPlannedAirspaceFlowPrograms(page.text);
    const advisoryNotices: string[] = [];
    if (!page.sentAt) {
      advisoryNotices.push(
        `Plan send time is unavailable because FAA advisory ${reference} has no readable signature.`,
      );
    }
    if (!airspaceFlowProgramsPlanned) {
      advisoryNotices.push(
        `FAA advisory ${reference} has no readable planned Airspace Flow Program section.`,
      );
    }
    return {
      ...(page.sentAt !== undefined && { sentAt: page.sentAt }),
      ...(airspaceFlowProgramsPlanned !== undefined && { airspaceFlowProgramsPlanned }),
      advisoryNotices,
    };
  } catch (error) {
    if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
    const reason = error.data?.reason;
    if (!ADVISORY_READ_FAILURES.has(reason)) throw error;
    ctx.log.warning(
      'Plan advisory read failed; omitting send time and planned Airspace Flow Programs',
      {
        advisoryNumber: advisory.number,
        advisoryDate: advisory.date,
        reason,
      },
    );
    return {
      advisoryNotices: [
        `Plan send time and planned Airspace Flow Programs are unavailable because FAA advisory ${reference} could not be read. Call faa_delays_get_advisory with its number and date for the reason and recovery guidance.`,
      ],
    };
  }
}

function renderPlanned(heading: string, items: TerminalPlannedItem[]): string[] {
  const lines = ['', `## ${heading} (${items.length})`];
  if (items.length === 0) return [...lines, '', 'None listed.'];
  items.forEach((item, index) => {
    const airports = item.airports ? ` · airports: ${item.airports.join(', ')}` : '';
    lines.push('', `${index + 1}. ${plannedMeta(item)}${airports}`, blockquote(item.text));
  });
  return lines;
}

export const getOperationsPlan = tool('faa_delays_get_operations_plan', {
  title: 'Get FAA Operations Plan',
  description:
    "Get the FAA Command Center's current operations plan: terminal programs (possible ground stops and delay programs by airport) and en-route initiatives (route closures, severe-weather avoidance plans) expected later in the day, each with its planned UTC time and stated likelihood. Includes planned Airspace Flow Programs and the send time from the linked advisory when available, plus current ATCSCC announcements. The advisory reference opens the full plan text with faa_delays_get_advisory, including active constraints, runway closures, and the EVENT TIME line that dates planned items.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({}),
  output: z.object({
    fetchedAt: z
      .string()
      .describe(
        'When this server fetched the operations plan from the FAA (UTC ISO); with the 60 s cache it can trail the call by up to a minute.',
      ),
    advisory: AdvisoryRefSchema.optional(),
    sentAt: z
      .string()
      .optional()
      .describe(
        "When the FAA signed the plan advisory, ISO 8601 UTC, when available. Use the advisory's EVENT TIME line to date individual planned items.",
      ),
    terminalPlanned: z
      .array(TerminalPlannedItemSchema)
      .describe(
        'Terminal programs the FAA expects later today: possible ground stops and delay programs by airport, in plan order.',
      ),
    enRoutePlanned: z
      .array(PlannedItemSchema)
      .describe(
        'En-route initiatives the FAA expects later today: route closures, severe-weather avoidance plans (SWAP), and coded departure routes (CDRs), in plan order.',
      ),
    airspaceFlowProgramsPlanned: z
      .array(
        z
          .string()
          .describe('One FAA-authored line from the planned Airspace Flow Program section.'),
      )
      .optional()
      .describe(
        'Planned Airspace Flow Programs from the linked advisory, in FAA wording and order. An empty array means the FAA explicitly reports NONE. Absent when the linked advisory or this section could not be read.',
      ),
    announcements: z
      .array(
        z
          .object({
            text: z.string().describe('Announcement text (FAA-authored).'),
          })
          .describe('One ATCSCC announcement.'),
      )
      .optional()
      .describe(
        'Current ATCSCC announcements; [] when there are none, absent when that FAA list could not be read.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Guidance on an empty plan, a missing advisory link, or partial data.'),
  },
  enrichmentTrailer: { notice: { render: blockquote } },
  errors: [
    {
      reason: 'feed_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'NAS Status unreachable, 5xx, an attempt timeout, or an HTML maintenance page, after retries',
      recovery:
        'The FAA NAS Status feed is temporarily unreachable; call faa_delays_get_operations_plan again in about a minute.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "The FAA returned 429 after retries, or this server's queue to the FAA would wait past 10 s while backing off from an FAA 429",
      recovery:
        "The FAA feed is limiting request rate; wait the retryAfter interval in this error's data (about a minute when it carries none), then call faa_delays_get_operations_plan again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The 20 s retry budget ran out',
      recovery:
        'The FAA NAS Status feed is responding slowly; call faa_delays_get_operations_plan again in about a minute.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'pacer_shed',
      code: JsonRpcErrorCode.RateLimited,
      when: "This server's own queue to the FAA would wait past 10 s with no FAA 429 backoff in effect",
      recovery:
        "This server is pacing its requests to the FAA; wait the retryAfter seconds in this error's data, then call faa_delays_get_operations_plan again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'feed_contract_changed',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The feed path returned 404/410, or a body whose shape this server no longer recognizes',
      recovery:
        "The FAA NAS Status feed is not serving the format this server reads, which usually means the FAA changed it, so an immediate retry will not help; faa_delays_list_advisories with control_element DCC still lists today's national advisories, the operations plan among them, and faa_delays_get_advisory reads it in full by number and date.",
      retryable: false,
      thrownBy: 'service',
    },
  ],

  async handler(_input, ctx) {
    const nas = getNasStatusService();
    const [planResult, announcementsResult] = await Promise.allSettled([
      nas.getOperationsPlan(ctx).then(async (plan) => {
        ctx.signal.throwIfAborted();
        const advisory = plan.advisory ? await readPlanAdvisory(plan.advisory, ctx) : undefined;
        return { plan, advisory };
      }),
      nas.getAnnouncements(ctx),
    ]);
    if (planResult.status === 'rejected') throw planResult.reason;
    if (announcementsResult.status === 'rejected' && ctx.signal.aborted) {
      throw announcementsResult.reason;
    }

    ctx.signal.throwIfAborted();
    const { plan, advisory } = planResult.value;
    const { sentAt, airspaceFlowProgramsPlanned } = advisory ?? {};
    const announcements =
      announcementsResult.status === 'fulfilled'
        ? announcementsResult.value.rows.map((text) => ({ text }))
        : undefined;

    const notices = unreadableSectionsNotice(plan.unreadableSections);
    if (
      plan.terminalPlanned.length === 0 &&
      plan.enRoutePlanned.length === 0 &&
      notices.length === 0
    ) {
      notices.push(
        'The NAS Status feed lists no terminal or en-route planned programs. faa_delays_list_active_events shows what is active now.',
      );
    }
    if (advisory) {
      notices.push(...advisory.advisoryNotices);
    } else {
      notices.push(
        'The feed carried no advisory link for this plan, so planned Airspace Flow Programs are unavailable.',
      );
    }
    if (announcementsResult.status === 'rejected') {
      ctx.log.warning('Announcements leg failed; omitting announcements', {
        error:
          announcementsResult.reason instanceof Error
            ? announcementsResult.reason.message
            : String(announcementsResult.reason),
      });
      notices.push('ATCSCC announcements are omitted because that FAA list could not be read.');
    }
    const skipped =
      plan.skippedRows +
      (announcementsResult.status === 'fulfilled' ? announcementsResult.value.skippedRows : 0);
    if (skipped > 0) notices.push(skippedRowsNotice(skipped));
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Operations plan read', {
      announcements: announcements?.length ?? 'unavailable',
      enRoute: plan.enRoutePlanned.length,
      terminal: plan.terminalPlanned.length,
    });
    return {
      fetchedAt: plan.fetchedAt,
      ...(plan.advisory && { advisory: plan.advisory }),
      ...(sentAt && { sentAt }),
      terminalPlanned: plan.terminalPlanned,
      enRoutePlanned: plan.enRoutePlanned,
      ...(airspaceFlowProgramsPlanned && { airspaceFlowProgramsPlanned }),
      ...(announcements && { announcements }),
    };
  },

  format: (result) => {
    const lines = [`**Fetched:** ${result.fetchedAt}`];
    lines.push(
      result.advisory
        ? `**Plan advisory:** ${advisoryLine(result.advisory)}${result.sentAt ? ` · sent ${result.sentAt}` : ''}`
        : '**Plan advisory:** none linked',
    );
    lines.push(...renderPlanned('Terminal planned', result.terminalPlanned));
    lines.push(...renderPlanned('En-route planned', result.enRoutePlanned));
    if (result.airspaceFlowProgramsPlanned) {
      const programs = result.airspaceFlowProgramsPlanned;
      lines.push(
        '',
        `## Airspace flow programs planned (${programs.length})`,
        '',
        programs.length === 0 ? 'None.' : fenced(programs.join('\n')),
      );
    }
    if (result.announcements) {
      lines.push('', `## ATCSCC announcements (${result.announcements.length})`);
      if (result.announcements.length === 0) lines.push('', 'None.');
      for (const announcement of result.announcements) {
        lines.push('', blockquote(announcement.text));
      }
    } else {
      lines.push(
        '',
        '## ATCSCC announcements',
        '',
        'Not available: that FAA list could not be read.',
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
