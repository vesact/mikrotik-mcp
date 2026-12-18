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
import { RestError } from '../types/index.js';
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
    rollbackMinutes: z
      .number()
      .int()
      .min(1)
      .max(60)
      .optional()
      .describe('Undo after N minutes unless confirmed (not for remove or secrets)'),
  })
  .strict();

export type Change = {
  path: string;
  action: Action;
  id?: string;
  values?: Record<string, string>;
  rollbackMinutes?: number;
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
  if (c.rollbackMinutes !== undefined) {
    if (c.action === 'remove') {
      return 'rollback cannot recreate a removed record: disable it with rollback instead.';
    }
    const menu = normalizeMenuPath(c.path);
    const secret = Object.keys(c.values ?? {}).find((k) => isSecretField(k, menu));
    if (secret) {
      return `rollback is not available when setting ${secret}: the old value is never read back.`;
    }
  }
  return undefined;
}

/**
 * The scheduler script: remove the scheduler, then try the revert and log a
 * warning if it fails. Checked on RouterOS 7.22.1: the script keeps running
 * after removing its own scheduler, and on-error catches the failure.
 */
export function rollbackScript(name: string, revert: string): string {
  return (
    `/system scheduler remove [find name="${name}"]; ` +
    `:do { ${revert} } on-error={ :log warning "mikrotik-mcp: ${name} could not undo the change" }`
  );
}

/** The add arguments with the rollback marker appended to the comment. */
export function withMarker(
  values: Record<string, string> | undefined,
  name: string,
): Record<string, string> {
  const comment = values?.comment;
  return { ...values, comment: `${comment ? `${comment} ` : ''}${rollbackMarker(name)}` };
}

/** Marker added to a record's comment so a scheduled rollback can find it after add. */
export function rollbackMarker(name: string): string {
  return `mcp:${name}`;
}

/**
 * The CLI command that undoes a change, from the record as it was before.
 * add removes records whose comment carries the marker: the id is unknown
 * until the record exists, and the rollback must be scheduled first.
 */
export function revertCli(c: Change, before: RosRecord | undefined, name: string): string {
  const menu = normalizeMenuPath(c.path);
  const words = `/${menu.slice(1).split('/').join(' ')}`;
  const id = c.id ? ` ${c.id}` : '';
  switch (c.action) {
    case 'add':
      return `${words} remove [find where comment~"${rollbackMarker(name)}"]`;
    case 'set': {
      const keys = Object.keys(c.values ?? {});
      // REST leaves unset properties out; "" is not "unset" and RouterOS rejects it for many fields.
      const unset = keys.find((k) => before?.[k] === undefined);
      if (unset) throw new Error(`rollback cannot restore ${unset}: it had no value before.`);
      return `${words} set${id} ${keys.map((k) => `${k}=${cliValue(before?.[k] ?? '')}`).join(' ')}`;
    }
    case 'enable':
    case 'disable':
      if (before?.disabled === undefined) {
        throw new Error('rollback cannot restore the enabled state: this menu does not report it.');
      }
      return `${words} set${id} disabled=${before.disabled === 'true' ? 'yes' : 'no'}`;
    case 'remove':
      throw new Error('remove has no rollback');
  }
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
      const results = await fanOut(deps, target, async (cred, d) => {
        const current = await currentRecord(d.transport, cred, change);
        const shown =
          change.action === 'add' && change.rollbackMinutes !== undefined
            ? { ...change, values: withMarker(change.values, 'mcp-rollback-<id>') }
            : change;
        return {
          cli: toCli(shown),
          current,
          ...(change.rollbackMinutes !== undefined
            ? { revert: revertCli(change, current, 'mcp-rollback-<id>') }
            : {}),
        };
      });
      return toolResult(results);
    },
  );

  server.registerTool(
    'apply_change',
    {
      description:
        'Add, set, remove, enable or disable a record on a RouterOS menu, then read it back. ' +
        'Same arguments as preview_change; preview first. With rollbackMinutes the router undoes ' +
        'it unless you then apply rollback.confirm.',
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
        let rollback:
          | { revert: string; inMinutes: number; confirm: Change & { id: string } }
          | undefined;
        let body = req.body;
        if (change.rollbackMinutes !== undefined) {
          // Scheduled before the change, so it still runs if the change cuts this server off.
          const name = `mcp-rollback-${randomUUID().slice(0, 8)}`;
          const revert = revertCli(change, before, name);
          if (change.action === 'add') body = withMarker(change.values, name);
          const scheduled = (await d.transport.execute(
            cred,
            '/system/scheduler',
            {
              name,
              interval: `${change.rollbackMinutes}m`,
              comment: 'mikrotik-mcp: undoes a change unless confirmed',
              // Remove itself first: a failing revert must not leave it repeating every N minutes.
              'on-event': rollbackScript(name, revert),
            },
            { method: 'PUT' },
          )) as RosRecord;
          rollback = {
            revert,
            inMinutes: change.rollbackMinutes,
            confirm: { path: '/system/scheduler', action: 'remove', id: scheduled['.id'] },
          };
        }
        let response: unknown;
        try {
          response = await d.transport.execute(cred, req.path, body, { method: req.method });
        } catch (err) {
          if (!rollback) throw err;
          const message = err instanceof Error ? err.message : String(err);
          const sched = rollback.confirm.id;
          // Only a definite rejection (HTTP 4xx) proves nothing changed. On a timeout or a
          // dropped connection the change may be applied: keep the rollback armed.
          if (!(err instanceof RestError && err.statusCode >= 400 && err.statusCode < 500)) {
            throw new Error(
              `${message}. The change may have been applied: rollback scheduler ${sched} will ` +
                `undo it in ${rollback.inMinutes} min unless you remove it.`,
            );
          }
          try {
            await d.transport.execute(cred, `/system/scheduler/${sched}`, undefined, {
              method: 'DELETE',
            });
          } catch (cleanup) {
            throw new Error(
              `${message}. Removing rollback scheduler ${sched} also failed ` +
                `(${cleanup instanceof Error ? cleanup.message : String(cleanup)}): remove it by hand.`,
            );
          }
          throw err;
        }
        const createdId =
          change.action === 'add' && response && typeof response === 'object'
            ? (response as RosRecord)['.id']
            : undefined;
        const id = change.id ?? createdId;
        // After an add without an id in the response, there is no record to read back.
        let after: RosRecord | undefined;
        let readError: string | undefined;
        if (change.action !== 'remove' && !(change.action === 'add' && !createdId)) {
          try {
            const read = await d.transport.query(cred, id ? `${menu}/${id}` : menu);
            after = cleanRecord(read[0] ?? {}, menu);
          } catch (err) {
            // The change is made: still return the rollback so it can be confirmed.
            readError = `applied, but reading it back failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        return {
          cli: toCli(
            body === req.body ? change : { ...change, values: body as Record<string, string> },
          ),
          before,
          after,
          ...(createdId ? { id: createdId } : {}),
          ...(readError ? { readError } : {}),
          ...(rollback ? { rollback } : {}),
        };
      });
      return toolResult(results);
    },
  );
}
