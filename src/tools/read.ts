/**
 * Read tools: one tool per area, one `section` argument per RouterOS menu.
 *
 * Every section is a plain REST GET. Adding a section is one line in a table
 * below; it needs no new tool, so the tool list stays short.
 */

import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fanOut } from '../fan-out.js';
import type { CredentialProvider, DeviceTransport, RosRecord } from '../types/index.js';
import { limitArg, READ, targetArg } from './common.js';
import { cleanRecord, DEFAULT_LIMIT, page, toolResult } from './output.js';

/** A RouterOS menu: its REST path, and whether it holds one record or a list. */
export type Section = { path: string; single?: true };

/** Section tables, keyed by tool name, then by section name. */
export const SECTIONS = {
  get_system: {
    identity: { path: '/system/identity', single: true },
    resource: { path: '/system/resource', single: true },
    clock: { path: '/system/clock', single: true },
    health: { path: '/system/health' },
    routerboard: { path: '/system/routerboard', single: true },
    watchdog: { path: '/system/watchdog', single: true },
    packages: { path: '/system/package' },
    license: { path: '/system/license', single: true },
    history: { path: '/system/history' },
    note: { path: '/system/note', single: true },
    lcd: { path: '/system/lcd', single: true },
    certificates: { path: '/certificate' },
    users: { path: '/user' },
    scheduler: { path: '/system/scheduler' },
    scripts: { path: '/system/script' },
    logging: { path: '/system/logging' },
    ntp: { path: '/system/ntp/client', single: true },
    snmp: { path: '/snmp', single: true },
    files: { path: '/file' },
    netwatch: { path: '/tool/netwatch' },
  },
  get_interfaces: {
    interfaces: { path: '/interface' },
    'list-members': { path: '/interface/list/member' },
    bridges: { path: '/interface/bridge' },
    'bridge-ports': { path: '/interface/bridge/port' },
    'bridge-vlans': { path: '/interface/bridge/vlan' },
    'bridge-hosts': { path: '/interface/bridge/host' },
    neighbors: { path: '/ip/neighbor' },
  },
  get_ip: {
    addresses: { path: '/ip/address' },
    arp: { path: '/ip/arp' },
    routes: { path: '/ip/route' },
    pools: { path: '/ip/pool' },
    settings: { path: '/ip/settings', single: true },
    services: { path: '/ip/service' },
    'dhcp-clients': { path: '/ip/dhcp-client' },
    'dhcp-servers': { path: '/ip/dhcp-server' },
    'dhcp-leases': { path: '/ip/dhcp-server/lease' },
    'dhcp-networks': { path: '/ip/dhcp-server/network' },
    dns: { path: '/ip/dns', single: true },
    'dns-static': { path: '/ip/dns/static' },
  },
  get_firewall: {
    filter: { path: '/ip/firewall/filter' },
    nat: { path: '/ip/firewall/nat' },
    mangle: { path: '/ip/firewall/mangle' },
    'address-list': { path: '/ip/firewall/address-list' },
    connections: { path: '/ip/firewall/connection' },
  },
  get_ppp: {
    profiles: { path: '/ppp/profile' },
    secrets: { path: '/ppp/secret' },
    active: { path: '/ppp/active' },
    aaa: { path: '/ppp/aaa', single: true },
    radius: { path: '/radius' },
  },
} as const satisfies Record<string, Record<string, Section>>;

/** One sentence per tool; the section names are in the schema enum. */
const DESCRIPTIONS: Record<keyof typeof SECTIONS, string> = {
  get_system:
    'Read system state: identity, CPU/memory (resource), clock, hardware health, packages, ' +
    'users, scheduler, scripts, files, netwatch and other /system settings.',
  get_interfaces:
    'Read interfaces with their traffic counters, bridges, ports, VLANs, MAC table and neighbors.',
  get_ip:
    'Read IP addresses, ARP, routes, pools, IP services, DHCP clients/servers/leases and DNS.',
  get_firewall:
    'Read firewall filter, NAT and mangle rules, address lists and tracked connections.',
  get_ppp:
    'Read PPP profiles, secrets (passwords redacted), active sessions, AAA and RADIUS servers.',
};

/** Fetch one section from one device: a cleaned record, or a capped list. */
export async function readSection(
  transport: DeviceTransport,
  cred: Parameters<DeviceTransport['query']>[0],
  section: Section,
  limit: number,
): Promise<RosRecord | ReturnType<typeof page>> {
  const records = await transport.query(cred, section.path);
  if (section.single) return cleanRecord(records[0] ?? {}, section.path);
  return page(records, limit, 'start', section.path);
}

export function registerReadTools(
  server: McpServer,
  provider: CredentialProvider,
  transport: DeviceTransport,
): void {
  for (const [name, sections] of Object.entries(SECTIONS) as [
    keyof typeof SECTIONS,
    Record<string, Section>,
  ][]) {
    const keys = Object.keys(sections) as [string, ...string[]];
    server.registerTool(
      name,
      {
        description: DESCRIPTIONS[name],
        inputSchema: z
          .object({
            target: targetArg,
            section: z.enum(keys).describe('RouterOS menu to read'),
            limit: limitArg,
          })
          .strict(),
        annotations: READ,
      },
      async ({ target, section, limit }) => {
        const deps = { provider, transport, sessionId: randomUUID() };
        const results = await fanOut(deps, target, (cred, d) =>
          readSection(d.transport, cred, sections[section], limit ?? DEFAULT_LIMIT),
        );
        return toolResult(results);
      },
    );
  }

  server.registerTool(
    'get_logs',
    {
      description:
        'Read the newest log entries, optionally only those whose topics contain a word.',
      inputSchema: z
        .object({
          target: targetArg,
          topics: z
            .string()
            .optional()
            .describe('Keep entries whose topics contain this, e.g. "dhcp"'),
          limit: limitArg,
        })
        .strict(),
      annotations: READ,
    },
    async ({ target, topics, limit }) => {
      const deps = { provider, transport, sessionId: randomUUID() };
      const pattern = topics?.toLowerCase();
      const results = await fanOut(deps, target, async (cred, d) => {
        const records = await d.transport.query(cred, '/log');
        const kept = pattern
          ? records.filter((r) => (r.topics ?? '').toLowerCase().includes(pattern))
          : records;
        return page(kept, limit ?? DEFAULT_LIMIT, 'end', '/log');
      });
      return toolResult(results);
    },
  );
}
