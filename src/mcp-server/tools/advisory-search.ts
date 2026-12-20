/**
 * @fileoverview Search ATCSCC indexes first, then check only unresolved reroute cancellations.
 * @module mcp-server/tools/advisory-search
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, timeout } from '@cyanheads/mcp-ts-core/errors';
import type { AdvisoryCategory } from '@/services/advisory/advisory-ref.js';
import { type AdvisoryIndexRow, getAdvisoryService } from '@/services/advisory/advisory-service.js';

const SEARCH_BUDGET_MS = 45_000;
const ADVISORY_FAILURES = new Set([
  'advisory_service_unavailable',
  'advisory_contract_changed',
  'upstream_rate_limited',
  'retry_deadline_exceeded',
  'pacer_shed',
]);

/** Fold both operands for literal matching without changing the query echo or FAA text. */
export function foldQuery(text: string): string {
  // Discard standalone marks before NFD can spend time reordering them.
  return text
    .replace(/\p{M}+/gu, '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Only the opening statement is searchable. Remarks can name unrelated routes. */
function cancellationLine(text: string): string | undefined {
  const [first] = text.trimStart().split(/[\r\n\u2028\u2029]/, 1);
  if (!first) return;
  const line = foldQuery(first);
  const suffix = ' has been cancelled.';
  if (!line.endsWith(suffix)) return;
  const name = line.slice(0, -suffix.length);
  // A leading field label is not a reroute name. FCA prefixes are part of the name.
  if (name.includes(':') && (!name.startsWith('fca') || name.endsWith(':'))) return;
  return line;
}

/** Whether a control element is `code` whole, or holds it as a `/`- or space-separated part. */
function hasControlElement(controlElement: string | undefined, code: string): boolean {
  if (!controlElement) return false;
  const element = controlElement.toUpperCase();
  return element === code || element.split(/[\s/]+/).includes(code);
}

/** Keep key order independent of completion order. Only index reads can use both slots. */
async function readBatch<Key, Value>(
  keys: Key[],
  signal: AbortSignal,
  concurrency: 1 | 2,
  read: (key: Key) => Promise<Value>,
) {
  const pending = keys.values();
  const values = new Map<Key, Value>();
  let failure: McpError | undefined;
  async function worker() {
    for (const key of pending) {
      if (signal.aborted) return;
      try {
        values.set(key, await read(key));
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof McpError)) throw error;
        const reason = error.data?.reason;
        if (typeof reason !== 'string' || !ADVISORY_FAILURES.has(reason)) throw error;
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { values, failure };
}

/** Search newest-first dates under one caller-local deadline. Shared loads keep their own timers. */
export async function searchAdvisories(
  dates: string[],
  categories: AdvisoryCategory[] | undefined,
  element: string | undefined,
  queryText: string | undefined,
  ctx: Context,
) {
  const service = getAdvisoryService();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SEARCH_BUDGET_MS);
  const signal = AbortSignal.any([ctx.signal, deadline.signal]);
  const caller = { ...ctx, signal };
  try {
    const { values: indexes, failure } = await readBatch(dates, signal, 2, (date) =>
      service.listAdvisories(date, categories, caller),
    );
    ctx.signal.throwIfAborted();
    if (!indexes.size) {
      throw (
        failure ??
        timeout('The FAA advisory indexes did not arrive before the search deadline.', {
          reason: 'retry_deadline_exceeded',
        })
      );
    }
    const daysRead: string[] = [];
    const daysUnavailable: string[] = [];
    const query = queryText ? foldQuery(queryText) : '';
    const matches = (text: string) => foldQuery(text).includes(query);
    const rows: AdvisoryIndexRow[] = [];
    const hits = new Set<AdvisoryIndexRow>();
    const unresolved: AdvisoryIndexRow[] = [];
    let skippedRows = 0;
    for (const date of dates) {
      const index = indexes.get(date);
      if (!index) {
        daysUnavailable.push(date);
        continue;
      }
      daysRead.push(date);
      skippedRows += index.skippedRows;
      for (const row of index.rows) {
        rows.push(row);
        if (element && !hasControlElement(row.controlElement, element)) continue;
        if (
          !query ||
          (row.controlElement && matches(row.controlElement)) ||
          (row.subject && matches(row.subject)) ||
          row.details?.some(matches)
        ) {
          hits.add(row);
        } else if (row.subject?.toUpperCase() === 'REROUTE CANCELLATION') {
          unresolved.push(row);
        }
      }
    }
    const { values: cancellationMatches } = await readBatch(unresolved, signal, 1, async (row) => {
      const page = await service.getCancellation(row, caller, row === unresolved[0]);
      if (!page?.found || !page.text) return;
      return cancellationLine(page.text)?.includes(query);
    });
    ctx.signal.throwIfAborted();
    let unavailableCancellations = 0;
    for (const row of unresolved) {
      const matched = cancellationMatches.get(row);
      if (matched === undefined) unavailableCancellations++;
      else if (matched) hits.add(row);
    }
    return {
      daysRead,
      daysUnavailable,
      rowCount: rows.length,
      matching: rows.filter((row) => hits.has(row)),
      skippedRows,
      unavailableCancellations,
    };
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}
