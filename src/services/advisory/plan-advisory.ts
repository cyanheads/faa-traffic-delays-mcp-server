/**
 * @fileoverview Event window and printed sections in ATCSCC operations plans.
 * @module services/advisory/plan-advisory
 */

import { nearestUtcMinute } from './advisory-service.js';

const HEADINGS = {
  airspaceFlowProgramsPlanned: /^AIRSPACE FLOW PROGRAM(?:\(S\)|S)?[ \t]+PLANNED[ \t]*:$/i,
  terminalConstraints: /^TERMINAL[ \t]+CONSTRAINT(?:\(S\)|S)?[ \t]*:$/i,
  enRouteConstraints: /^EN[ \t-]*ROUTE[ \t]+CONSTRAINT(?:\(S\)|S)?[ \t]*:$/i,
  runwayEquipmentReports:
    /^RUNWAY\/EQUIPMENT(?:\/(?:POSSIBLE )?SYSTEM IMPACT REPORTS(?:[ \t]*\(SIRS\))?)?[ \t]*:$/i,
};
type Section = keyof typeof HEADINGS;
const sectionKeys = Object.keys(HEADINGS) as Section[];

const SECTION_HEADING = /^[A-Z][A-Z0-9 \t/&(),.'_-]*:$/i;
const NUMBERED_HEADING = /^\d+\.[ \t]+[A-Z]/i;
const FOOTER =
  /^(?:NEXT (?:PLANNING WEBINAR|PLANNING TELCON|OPERATIONS TELCON)[ \t]*:|\d{6}-\d{6}$|\d{2}\/\d{2}\/\d{2}[ \t]+\d{2}:\d{2}\b)/i;
const EVENT_LABEL = /^EVENT[ \t]+TIME[ \t]*:/i;
const EVENT_START = /^(\d{2})\/(\d{2})(\d{2})(?=$|[ \t-])/;

/** Each readable field stands alone. Only a lone NONE confirms an empty section. */
export function parsePlanAdvisory(text: string, date: string) {
  const sections: Partial<Record<Section, string[]>> = {};
  let current: string[] | undefined;
  let eventTime: string | undefined;
  for (const line of text.split(/\r\n?|\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (FOOTER.test(trimmed)) break;
    const label = EVENT_LABEL.exec(trimmed);
    if (label) {
      eventTime = trimmed.slice(label[0].length).trim();
      current = undefined;
    } else if (SECTION_HEADING.test(trimmed) || NUMBERED_HEADING.test(trimmed)) {
      const section = sectionKeys.find((key) => HEADINGS[key].test(trimmed));
      if (section) sections[section] ??= [];
      current = section && sections[section];
    } else {
      current?.push(line);
    }
  }
  for (const key of sectionKeys) {
    const lines = sections[key];
    if (!lines) continue;
    if (!lines.length) delete sections[key];
    else if (lines.some((line) => /^NONE$/i.test(line.trim()))) {
      if (lines.length === 1) sections[key] = [];
      else delete sections[key];
    }
  }
  const start = eventTime && EVENT_START.exec(eventTime);
  const eventStart =
    start && nearestUtcMinute(date, Number(start[1]), Number(start[2]), Number(start[3]));
  return {
    ...sections,
    ...(eventTime && { eventTime }),
    ...(eventStart && { eventStart }),
  };
}
