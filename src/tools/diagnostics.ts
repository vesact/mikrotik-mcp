/**
 * Network action tools. They change no configuration but make the device send
 * traffic or act on other hosts, so READ_ONLY mode withholds them.
 *
 * - run_diagnostic: measurements (ping, traceroute, torch, scans, …)
 * - fetch_file:     downloads a URL onto the device (can overwrite a file)
 * - send_wol:       wakes another machine
 * - generate_traffic: floods an interface with test traffic
 *
 * They stay separate tools so a client can approve each kind on its own.
 * Durations are capped at 50 s to stay inside the 60 s REST timeout.
 */

import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fanOut } from '../fan-out.js';
import type { CredentialProvider, DeviceTransport } from '../types/index.js';
import { DESTRUCTIVE, NETWORK_ACTION, targetArg } from './common.js';
import { toolError, toolResult } from './output.js';

/** Longest run, in seconds, that fits the 60 s REST timeout. */
export const MAX_DURATION = 50;

type DiagnosticArgs = {
  address?: string;
  count?: number;
  interface?: string;
  duration?: number;
  protocol?: 'tcp' | 'udp';
  addressRange?: string;
};

/** A diagnostic: its REST path, the argument it cannot run without, and its request body. */
type Diagnostic = {
  path: string;
  requires?: keyof DiagnosticArgs;
  body: (a: DiagnosticArgs) => Record<string, string>;
};

const dur = (a: DiagnosticArgs, fallback: number): string =>
  String(Math.min(a.duration ?? fallback, MAX_DURATION));

/** Drop unset keys so RouterOS only receives the arguments that were given. */
function defined(body: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(body).filter((e): e is [string, string] => e[1] !== undefined),
  );
}

export const DIAGNOSTICS: Record<string, Diagnostic> = {
  ping: {
    path: '/ping',
    requires: 'address',
    body: (a) => ({ address: a.address ?? '', count: String(a.count ?? 4) }),
  },
  traceroute: {
    path: '/tool/traceroute',
    requires: 'address',
    body: (a) => ({ address: a.address ?? '', count: '1', 'use-dns': 'no' }),
  },
  'bandwidth-test': {
    path: '/tool/bandwidth-test',
    requires: 'address',
    body: (a) => defined({ address: a.address, protocol: a.protocol, duration: dur(a, 10) }),
  },
  torch: {
    path: '/tool/torch',
    requires: 'interface',
    body: (a) => ({ interface: a.interface ?? '', duration: dur(a, 5) }),
  },
  sniffer: {
    path: '/tool/sniffer/quick',
    body: (a) => defined({ interface: a.interface, duration: dur(a, 5) }),
  },
  profile: { path: '/tool/profile', body: (a) => ({ duration: dur(a, 5) }) },
  'speed-test': { path: '/tool/speed-test', body: () => ({}) },
  'mac-scan': {
    path: '/tool/mac-scan',
    requires: 'interface',
    body: (a) => ({ interface: a.interface ?? '', duration: dur(a, 5) }),
  },
  'ip-scan': {
    path: '/tool/ip-scan',
    requires: 'addressRange',
    body: (a) =>
      defined({ 'address-range': a.addressRange, interface: a.interface, duration: dur(a, 5) }),
  },
};

export function registerDiagnosticTools(
  server: McpServer,
  provider: CredentialProvider,
  transport: DeviceTransport,
): void {
  const tests = Object.keys(DIAGNOSTICS) as [string, ...string[]];

  server.registerTool(
    'run_diagnostic',
    {
      description:
        'Run a network test from the device: ping, traceroute, bandwidth-test, torch, sniffer, ' +
        'profile (CPU), speed-test, mac-scan or ip-scan. Runs are capped at 50 s.',
      inputSchema: z
        .object({
          target: targetArg,
          test: z.enum(tests),
          address: z.string().optional().describe('Host or IP: ping, traceroute, bandwidth-test'),
          count: z.number().int().min(1).max(100).optional().describe('Ping count (default 4)'),
          interface: z
            .string()
            .optional()
            .describe('Interface: torch, mac-scan; optional for sniffer, ip-scan'),
          duration: z
            .number()
            .int()
            .min(1)
            .max(MAX_DURATION)
            .optional()
            .describe('Seconds (default 5, bandwidth-test 10)'),
          protocol: z.enum(['tcp', 'udp']).optional().describe('bandwidth-test protocol'),
          addressRange: z.string().optional().describe('CIDR for ip-scan, e.g. 10.0.0.0/24'),
        })
        .strict(),
      annotations: NETWORK_ACTION,
    },
    async ({ target, test, ...args }) => {
      const diag = DIAGNOSTICS[test];
      if (diag.requires && args[diag.requires] === undefined) {
        return toolError(`${test} needs the "${diag.requires}" argument.`);
      }
      const deps = { provider, transport, sessionId: randomUUID() };
      const results = await fanOut(deps, target, (cred, d) =>
        d.transport.execute(cred, diag.path, diag.body(args)),
      );
      return toolResult(results);
    },
  );

  server.registerTool(
    'fetch_file',
    {
      description:
        'Download a URL onto the device with /tool fetch. Overwrites an existing file at dstPath. ' +
        'Large downloads can exceed the 60 s REST timeout.',
      inputSchema: z
        .object({
          target: targetArg,
          url: z.string().describe('URL to download'),
          dstPath: z.string().optional().describe('File path on the device'),
        })
        .strict(),
      annotations: DESTRUCTIVE,
    },
    async ({ target, url, dstPath }) => {
      const deps = { provider, transport, sessionId: randomUUID() };
      const body = defined({ url, 'dst-path': dstPath });
      const results = await fanOut(deps, target, (cred, d) =>
        d.transport.execute(cred, '/tool/fetch', body),
      );
      return toolResult(results);
    },
  );

  server.registerTool(
    'send_wol',
    {
      description: 'Send a Wake-on-LAN packet from the device to a MAC address.',
      inputSchema: z
        .object({
          target: targetArg,
          mac: z.string().describe('MAC address to wake'),
          interface: z.string().optional().describe('Interface to send on'),
        })
        .strict(),
      annotations: { ...NETWORK_ACTION, idempotentHint: true },
    },
    async ({ target, mac, interface: iface }) => {
      const deps = { provider, transport, sessionId: randomUUID() };
      const results = await fanOut(deps, target, async (cred, d) => {
        await d.transport.execute(cred, '/tool/wol', defined({ mac, interface: iface }));
        return { sent: true };
      });
      return toolResult(results);
    },
  );

  server.registerTool(
    'generate_traffic',
    {
      description:
        'Start the traffic generator on an interface. It loads the link and can disturb ' +
        'production traffic.',
      inputSchema: z
        .object({
          target: targetArg,
          interface: z.string().describe('Interface to send on'),
          packetSize: z.number().int().min(28).max(65535).optional().describe('Bytes per packet'),
          mbps: z.number().positive().optional().describe('Target rate in Mbit/s'),
        })
        .strict(),
      annotations: NETWORK_ACTION,
    },
    async ({ target, interface: iface, packetSize, mbps }) => {
      const deps = { provider, transport, sessionId: randomUUID() };
      const body = defined({
        interface: iface,
        'packet-size': packetSize?.toString(),
        mbps: mbps?.toString(),
      });
      const results = await fanOut(deps, target, (cred, d) =>
        d.transport.execute(cred, '/tool/traffic-generator/quick', body),
      );
      return toolResult(results);
    },
  );
}
