/**
 * @fileoverview faa_delays_get_operations_plan — the ATCSCC operations plan: terminal and en-route
 * programs with their planned UTC times and stated likelihoods,
 * plus the event window, constraints, runway reports and planned AFPs from the advisory, and current
 * Command Center announcements.
 * @module mcp-server/tools/definitions/get-operations-plan
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { AdvisoryRef } from '@/services/advisory/advisory-ref.js';
import { type AdvisoryPage, getAdvisoryService } from '@/services/advisory/advisory-service.js';
import { parsePlanAdvisory } from '@/services/advisory/plan-advisory.js';
import { getNasStatusService } from '@/services/nas-status/nas-status-service.js';
import { advisoryLine, blockquote, fenced, inline } from '../format-helpers.js';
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

const planSection = (label: string) =>
  z
    .array(z.string().describe('One printed line from the FAA plan advisory.'))
    .optional()
    .describe(
      `${label} in FAA wording and order. An empty array means the FAA explicitly reports NONE. Absent when the linked advisory or this section could not be read.`,
    );

const ADVISORY_READ_FAILURES: ReadonlySet<unknown> = new Set([
  'advisory_service_unavailable',
  'advisory_contract_changed',
  'upstream_rate_limited',
  'pacer_shed',
  'retry_deadline_exceeded',
]);

const ADVISORY_FIELDS =
  'Plan send time, event window, terminal and en-route constraints, runway/equipment reports and planned Airspace Flow Programs';

async function readPlanAdvisory(advisory: AdvisoryRef, ctx: Context, notices: string[]) {
  const reference = `ADVZY ${advisory.number} (${advisory.date})`;
  let page: AdvisoryPage;
  try {
    page = await getAdvisoryService().getAdvisory(advisory.number, advisory.date, ctx);
  } catch (error) {
    if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
    const reason = error.data?.reason;
    if (!ADVISORY_READ_FAILURES.has(reason)) throw error;
    ctx.log.warning('Plan advisory read failed', {
      advisoryNumber: advisory.number,
      advisoryDate: advisory.date,
      reason,
    });
    notices.push(
      `${ADVISORY_FIELDS} are unavailable because FAA advisory ${reference} could not be read. Call faa_delays_get_advisory with its number and date for the reason and recovery guidance.`,
    );
    return;
  }
  if (!page.found) {
    notices.push(
      `${ADVISORY_FIELDS} are unavailable because the FAA advisories database has no page for ${reference}.`,
    );
    return;
  }
  const fields = parsePlanAdvisory(page.text ?? '', advisory.date);
  if (!page.sentAt) {
    notices.push(
      `Plan send time is unavailable because FAA advisory ${reference} has no readable signature.`,
    );
  }
  if (!fields.eventTime) {
    notices.push(`FAA advisory ${reference} has no readable EVENT TIME line or event start.`);
  } else if (!fields.eventStart) {
    notices.push(
      `The EVENT TIME line in FAA advisory ${reference} has no valid DD/HHMM event start.`,
    );
  }
  for (const [section, name] of [
    [fields.airspaceFlowProgramsPlanned, 'planned Airspace Flow Program'],
    [fields.terminalConstraints, 'terminal constraints'],
    [fields.enRouteConstraints, 'en-route constraints'],
    [fields.runwayEquipmentReports, 'runway/equipment reports'],
  ] as const) {
    if (!section) notices.push(`FAA advisory ${reference} has no readable ${name} section.`);
  }
  return { ...fields, ...(page.sentAt && { sentAt: page.sentAt }) };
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
    "Get the FAA Command Center's current operations plan, including terminal programs, en-route initiatives, planned UTC times, stated likelihoods and ATCSCC announcements. The linked advisory supplies its send time, event window, constraints, runway/equipment reports and planned Airspace Flow Programs when available. Only timeDate dates a planned item. Use faa_delays_get_advisory with the advisory number and date for the full text.",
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
        'When the FAA signed the plan advisory, ISO 8601 UTC. This dates the plan, independently of its event window and individual planned items.',
      ),
    eventTime: z
      .string()
      .optional()
      .describe('Event window as printed after EVENT TIME in the linked advisory.'),
    eventStart: z
      .string()
      .optional()
      .describe(
        'ISO 8601 UTC start of the plan window, resolving DD/HHMM to the day nearest the advisory date. Never dates an individual planned item.',
      ),
    terminalConstraints: planSection('Terminal constraints'),
    enRouteConstraints: planSection('En-route constraints'),
    runwayEquipmentReports: planSection('Runway, equipment and possible system impact reports'),
    terminalPlanned: z
      .array(TerminalPlannedItemSchema)
      .describe(
        'Possible ground stops and delay programs by airport, in plan order. The FAA can retain earlier items or include the following day.',
      ),
    enRoutePlanned: z
      .array(PlannedItemSchema)
      .describe(
        'Planned en-route initiatives including route closures, severe-weather avoidance plans (SWAP), and coded departure routes (CDRs), in plan order.',
      ),
    airspaceFlowProgramsPlanned: planSection('Planned Airspace Flow Programs'),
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
    const advisoryNotices: string[] = [];
    const [planResult, announcementsResult] = await Promise.allSettled([
      nas.getOperationsPlan(ctx).then(async (plan) => {
        ctx.signal.throwIfAborted();
        const advisory = plan.advisory
          ? await readPlanAdvisory(plan.advisory, ctx, advisoryNotices)
          : undefined;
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
    if (plan.advisory) {
      notices.push(...advisoryNotices);
    } else {
      notices.push(
        `The feed carried no advisory link for this plan. ${ADVISORY_FIELDS} are unavailable.`,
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
      ...advisory,
      terminalPlanned: plan.terminalPlanned,
      enRoutePlanned: plan.enRoutePlanned,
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
    if (result.eventTime) lines.push(`**Event time:** ${inline(result.eventTime)}`);
    if (result.eventStart) lines.push(`**Event start:** ${result.eventStart}`);
    lines.push(...renderPlanned('Terminal planned', result.terminalPlanned));
    lines.push(...renderPlanned('En-route planned', result.enRoutePlanned));
    for (const [name, section] of [
      ['Airspace flow programs planned', result.airspaceFlowProgramsPlanned],
      ['Terminal constraints', result.terminalConstraints],
      ['En-route constraints', result.enRouteConstraints],
      ['Runway/equipment reports', result.runwayEquipmentReports],
    ] as const) {
      if (!section) continue;
      lines.push(
        '',
        `## ${name} (${section.length})`,
        '',
        section.length === 0 ? 'None.' : fenced(section.join('\n')),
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
