/**
 * @fileoverview Shared event type and advisory category selection for form and array inputs.
 * @module mcp-server/tools/normalize-filter
 */

import type { AdvisoryCategory } from '@/services/advisory/advisory-ref.js';
import type { EventType } from './schemas.js';

const ALIASES = new Map<string, EventType & AdvisoryCategory>([
  ['afp', 'airspace_flow_program'],
  ['gdp', 'ground_delay_program'],
  ['gs', 'ground_stop'],
]);

function normalizeName(name: string): string {
  const key = name
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return ALIASES.get(key) ?? key;
}

/**
 * Leave blank form fields unset. Keep a comma-delimited name like "ground stop" whole,
 * otherwise try a whitespace list like "gs gdp". A nonblank selection with no names
 * must reach the enum validator so the caller gets its list of accepted values.
 */
export function normalizeFilter(value: unknown, options: readonly string[]): unknown {
  if (value === null) return;
  const names = new Set<unknown>();
  if (typeof value === 'string') {
    if (!value.trim()) return;
    for (const part of value.split(',')) {
      const name = normalizeName(part);
      if (options.includes(name)) {
        names.add(name);
        continue;
      }
      for (const word of part.split(/\s+/)) {
        if (word) names.add(normalizeName(word));
      }
    }
    if (!names.size) return [value];
  } else {
    if (!Array.isArray(value)) return value;
    if (!value.length) return;
    for (const item of value) names.add(typeof item === 'string' ? normalizeName(item) : item);
  }
  // One more distinct name than options proves invalidity and bounds the validation errors.
  return [...names].slice(0, options.length + 1);
}
