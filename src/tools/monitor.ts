/**
 * monitor_live: one-shot live measurements, the RouterOS `monitor … once`
 * commands. Read-only: they measure, they change nothing.
 *
 * Over REST these are POSTs to a command, so they go through
 * transport.execute, which redacts like a read.
 */

import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fanOut } from '../fan-out.js';
import type { CredentialProvider, DeviceTransport } from '../types/index.js';
import { READ, targetArg } from './common.js';
import { toolError, toolResult } from './output.js';

type Monitor = { path: string; interfacesArg?: 'interface' | 'numbers' };

export const MONITORS: Record<string, Monitor> = {
  traffic: { path: '/interface/monitor-traffic', interfacesArg: 'interface' },
  ethernet: { path: '/interface/ethernet/monitor', interfacesArg: 'numbers' },
  poe: { path: '/interface/ethernet/poe/monitor', interfacesArg: 'numbers' },
  resource: { path: '/system/resource/monitor' },
};

/**
 * Comma-separated interface names. RouterOS allows spaces and symbols in a
 * name ("ether1 - WAN", "<pppoe-user>"); the value goes into a JSON body, not
 * a CLI string, so only the separator is excluded.
 */
export const INTERFACES = /^[^,]+(,[^,]+)*$/;

/** The command body for one monitor, or an error message. */
export function monitorBody(kind: string, interfaces?: string): Record<string, string> | string {
  const m = MONITORS[kind];
  if (!m.interfacesArg) return { once: '' };
  if (!interfaces) return `${kind} needs interfaces, e.g. "ether1,ether2".`;
  return { [m.interfacesArg]: interfaces, once: '' };
}

export function registerMonitorTool(
  server: McpServer,
  provider: CredentialProvider,
  transport: DeviceTransport,
): void {
  const kinds = Object.keys(MONITORS) as [string, ...string[]];
  server.registerTool(
    'monitor_live',
    {
      description:
        'Measure now: traffic (bits/packets per second per interface), ethernet (link, rate, ' +
        'duplex), poe, or resource (CPU per core, free memory). One sample, read-only.',
      inputSchema: z
        .object({
          target: targetArg,
          kind: z.enum(kinds),
          interfaces: z
            .string()
            .max(512)
            .regex(INTERFACES)
            .optional()
            .describe('e.g. ether1,ether2'),
        })
        .strict(),
      annotations: READ,
    },
    async ({ target, kind, interfaces }) => {
      const body = monitorBody(kind, interfaces);
      if (typeof body === 'string') return toolError(body);
      const deps = { provider, transport, sessionId: randomUUID() };
      const results = await fanOut(deps, target, (cred, d) =>
        d.transport.execute(cred, MONITORS[kind].path, body, { method: 'POST' }),
      );
      return toolResult(results);
    },
  );
}
