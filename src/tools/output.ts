/**
 * Output shaping shared by every tool: what leaves the server and how big it is.
 *
 * - Secrets are redacted: RouterOS REST returns PPP passwords and RADIUS
 *   secrets in clear text to a full-permission account.
 * - Internal REST metadata (`.nextid`, `.dead`, `.about`, …) is dropped; `.id`
 *   is kept because RouterOS commands can address a record by it.
 * - Lists are capped per device and report their full size, so a large
 *   connection table or log cannot flood the model's context.
 * - JSON is compact: indentation costs tokens and helps nobody.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { DeviceResult, RosRecord } from '../types/index.js';

/** Rows returned per device when the caller gives no `limit`. */
export const DEFAULT_LIMIT = 100;

/** Highest `limit` a caller may ask for. */
export const MAX_LIMIT = 1000;

/**
 * Field names whose value is a credential. Matches `password`, `secret`,
 * `ipsec-secret`, `passphrase`, `wpa2-pre-shared-key`, …; leaves flags such as
 * the certificate `private-key` (a yes/no) alone.
 */
const SECRET_FIELD = /(^|-)(password|secret|passphrase|pre-shared-key)$/;

export const REDACTED = '[REDACTED]';

/** Redact credentials and drop internal REST metadata from one record. */
export function cleanRecord(record: RosRecord): RosRecord {
  const out: RosRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith('.') && key !== '.id') continue;
    out[key] = SECRET_FIELD.test(key) && value !== '' ? REDACTED : value;
  }
  return out;
}

/** A capped list: `total` rows exist on the device, `items` holds the ones returned. */
export type ListPage = { total: number; truncated: boolean; items: RosRecord[] };

/**
 * Clean and cap a list of records.
 * `from: 'end'` keeps the last rows (newest log entries) instead of the first.
 */
export function page(
  records: RosRecord[],
  limit: number,
  from: 'start' | 'end' = 'start',
): ListPage {
  const kept = from === 'end' ? records.slice(-limit) : records.slice(0, limit);
  return {
    total: records.length,
    truncated: records.length > kept.length,
    items: kept.map(cleanRecord),
  };
}

/** Characters of free text (run_command output) returned per device. */
export const MAX_TEXT = 20_000;

/** Cap free text, saying how much was cut so the model can narrow its command. */
export function capText(text: string, max: number = MAX_TEXT): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[truncated: ${text.length - max} more characters; narrow the command]`;
}

/** Wrap per-device results as a compact JSON tool result. */
export function toolResult(results: DeviceResult[] | unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(results) }] };
}

/** A tool-level error the model can read and correct (bad argument combination, …). */
export function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
