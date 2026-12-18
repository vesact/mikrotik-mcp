/**
 * Structured configuration changes, in two tools so a client can approve them
 * differently:
 *
 * - preview_change (read-only): what would change. The current record and the
 *   equivalent RouterOS CLI command. Changes nothing.
 * - apply_change (destructive): makes the change over REST, then reads the
 *   record back.
 *
 * Both take the same arguments. They cover most of what run_command is used
 * for, with validation, redaction, and a preview the user can check first.
 */

import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fanOut } from '../fan-out.js';
import { isSecretField, REDACTED } from '../redaction.js';
import type {
  CredentialProvider,
  DeviceCredential,
  DeviceTransport,
  RosRecord,
} from '../types/index.js';
import { DESTRUCTIVE, READ, targetArg } from './common.js';
import { cleanRecord, toolError, toolResult } from './output.js';
import { MENU_PATH, normalizeMenuPath } from './read.js';

export const ACTIONS = ['add', 'set', 'remove', 'enable', 'disable'] as const;
export type Action = (typeof ACTIONS)[number];

const RECORD_ID = /^\*[0-9A-Fa-f]+$/;
const FIELD = /^[a-z0-9][a-z0-9.-]*$/;

export const changeSchema = z
  .object({
    target: targetArg,
    path: z.string().regex(MENU_PATH),
    action: z.enum(ACTIONS),
    id: z
      .string()
      .regex(RECORD_ID)
      .optional()
      .describe('.id from a get_* result; none for add or a one-record menu'),
    values: z
      .record(z.string().regex(FIELD), z.string())
      .optional()
      .describe('CLI field=value pairs'),
  })
  .strict();

export type Change = {
  path: string;
  action: Action;
  id?: string;
  values?: Record<string, string>;
};

/** Argument problems the schema cannot express. Returns a message, or undefined when valid. */
/** Whether a target names more than one device ('all' or a comma list). */
export function isMultiTarget(target: string): boolean {
  return target.trim() === 'all' || target.includes(',');
}

export function validateChange(c: Change, target?: string): string | undefined {
  if (c.id && target !== undefined && isMultiTarget(target)) {
    return 'A record .id is local to one device: target a single device when passing id.';
  }
  const hasValues = c.values !== undefined && Object.keys(c.values).length > 0;
  if (c.action === 'add' && c.id) return 'add creates a record: do not pass id.';
  if ((c.action === 'add' || c.action === 'set') && !hasValues) return `${c.action} needs values.`;
  if (['remove', 'enable', 'disable'].includes(c.action)) {
    if (!c.id) return `${c.action} needs the record id (.id from a get_* result).`;
    if (hasValues) return `${c.action} takes no values.`;
  }
  return undefined;
}

/** Quote a CLI value when it needs it. */
function cliValue(v: string): string {
  if (/^[A-Za-z0-9._:/*@+,-]+$/.test(v)) return v;
  const escaped = v
    .replace(/(["\\$])/g, '\\$1')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

/** The equivalent RouterOS CLI command, with secret values redacted. */
export function toCli(c: Change): string {
  const menu = normalizeMenuPath(c.path);
  const words = menu.slice(1).split('/').join(' ');
  const args = Object.entries(c.values ?? {}).map(
    ([k, v]) => `${k}=${isSecretField(k, menu) ? REDACTED : cliValue(v)}`,
  );
  const id = c.id ? [c.id] : [];
  return [`/${words}`, c.action, ...id, ...args].join(' ');
}

/** The REST request that performs a change. */
export function toRequest(c: Change): {
  path: string;
  method: 'PUT' | 'PATCH' | 'DELETE' | 'POST';
  body?: Record<string, string>;
} {
  const menu = normalizeMenuPath(c.path);
  switch (c.action) {
    case 'add':
      return { path: menu, method: 'PUT', body: c.values };
    case 'set':
      return c.id
        ? { path: `${menu}/${c.id}`, method: 'PATCH', body: c.values }
        : { path: `${menu}/set`, method: 'POST', body: c.values };
    case 'remove':
      return { path: `${menu}/${c.id}`, method: 'DELETE' };
    case 'enable':
    case 'disable':
      return {
        path: `${menu}/${c.id}`,
        method: 'PATCH',
        body: { disabled: c.action === 'disable' ? 'yes' : 'no' },
      };
  }
}

/** The record a change acts on, cleaned; undefined for add. */
async function currentRecord(
  transport: DeviceTransport,
  cred: DeviceCredential,
  c: Change,
): Promise<RosRecord | undefined> {
  if (c.action === 'add') return undefined;
  const menu = normalizeMenuPath(c.path);
  const records = await transport.query(cred, c.id ? `${menu}/${c.id}` : menu);
  if (!c.id && records.length !== 1) {
    // Only a one-record menu (/system/identity) can be set without an id.
    throw new Error(`${menu} holds ${records.length} records: pass the id of the one to set.`);
  }
  return cleanRecord(records[0] ?? {}, menu);
}

export function registerChangeTools(
  server: McpServer,
  provider: CredentialProvider,
  transport: DeviceTransport,
): void {
  server.registerTool(
    'preview_change',
    {
      description:
        'Preview a config change (add, set, remove, enable, disable): the current record and ' +
        'the equivalent CLI command. Changes nothing.',
      inputSchema: changeSchema,
      annotations: READ,
    },
    async ({ target, ...change }) => {
      const problem = validateChange(change, target);
      if (problem) return toolError(problem);
      const deps = { provider, transport, sessionId: randomUUID() };
      const results = await fanOut(deps, target, async (cred, d) => ({
        cli: toCli(change),
        current: await currentRecord(d.transport, cred, change),
      }));
      return toolResult(results);
    },
  );

  server.registerTool(
    'apply_change',
    {
      description:
        'Add, set, remove, enable or disable a record on a RouterOS menu, then read it back. ' +
        'Same arguments as preview_change; preview first. No rollback.',
      inputSchema: changeSchema,
      annotations: DESTRUCTIVE,
    },
    async ({ target, ...change }) => {
      const problem = validateChange(change, target);
      if (problem) return toolError(problem);
      const menu = normalizeMenuPath(change.path);
      const req = toRequest(change);
      const deps = { provider, transport, sessionId: randomUUID() };
      const results = await fanOut(deps, target, async (cred, d) => {
        const before = await currentRecord(d.transport, cred, change);
        const response = await d.transport.execute(cred, req.path, req.body, {
          method: req.method,
        });
        const createdId =
          change.action === 'add' && response && typeof response === 'object'
            ? (response as RosRecord)['.id']
            : undefined;
        const id = change.id ?? createdId;
        // After an add without an id in the response, there is no record to read back.
        const after =
          change.action === 'remove' || (change.action === 'add' && !createdId)
            ? undefined
            : cleanRecord(
                (await d.transport.query(cred, id ? `${menu}/${id}` : menu))[0] ?? {},
                menu,
              );
        return { cli: toCli(change), before, after, ...(createdId ? { id: createdId } : {}) };
      });
      return toolResult(results);
    },
  );
}
