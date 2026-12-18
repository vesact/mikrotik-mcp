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
    'resource-cpu': { path: '/system/resource/cpu' },
    clock: { path: '/system/clock', single: true },
    health: { path: '/system/health' },
    routerboard: { path: '/system/routerboard', single: true },
    'routerboard-settings': { path: '/system/routerboard/settings', single: true },
    'device-mode': { path: '/system/device-mode', single: true },
    watchdog: { path: '/system/watchdog', single: true },
    packages: { path: '/system/package' },
    'package-update': { path: '/system/package/update', single: true },
    license: { path: '/system/license', single: true },
    history: { path: '/system/history' },
    note: { path: '/system/note', single: true },
    lcd: { path: '/system/lcd', single: true },
    leds: { path: '/system/leds' },
    certificates: { path: '/certificate' },
    users: { path: '/user' },
    'user-groups': { path: '/user/group' },
    'users-active': { path: '/user/active' },
    'ssh-keys': { path: '/user/ssh-keys' },
    scheduler: { path: '/system/scheduler' },
    scripts: { path: '/system/script' },
    'script-jobs': { path: '/system/script/job' },
    logging: { path: '/system/logging' },
    'logging-actions': { path: '/system/logging/action' },
    ntp: { path: '/system/ntp/client', single: true },
    'ntp-server': { path: '/system/ntp/server', single: true },
    snmp: { path: '/snmp', single: true },
    'snmp-communities': { path: '/snmp/community' },
    files: { path: '/file' },
    disks: { path: '/disk' },
    netwatch: { path: '/tool/netwatch' },
    containers: { path: '/container' },
  },
  get_interfaces: {
    interfaces: { path: '/interface' },
    lists: { path: '/interface/list' },
    'list-members': { path: '/interface/list/member' },
    ethernet: { path: '/interface/ethernet' },
    'switch-ports': { path: '/interface/ethernet/switch/port' },
    vlans: { path: '/interface/vlan' },
    bonding: { path: '/interface/bonding' },
    bridges: { path: '/interface/bridge' },
    'bridge-ports': { path: '/interface/bridge/port' },
    'bridge-vlans': { path: '/interface/bridge/vlan' },
    'bridge-hosts': { path: '/interface/bridge/host' },
    'bridge-filters': { path: '/interface/bridge/filter' },
    gre: { path: '/interface/gre' },
    eoip: { path: '/interface/eoip' },
    ipip: { path: '/interface/ipip' },
    vxlan: { path: '/interface/vxlan' },
    vrrp: { path: '/interface/vrrp' },
    macvlan: { path: '/interface/macvlan' },
    'internet-detection': { path: '/interface/detect-internet/state' },
    neighbors: { path: '/ip/neighbor' },
  },
  get_ip: {
    addresses: { path: '/ip/address' },
    arp: { path: '/ip/arp' },
    routes: { path: '/ip/route' },
    pools: { path: '/ip/pool' },
    'pool-used': { path: '/ip/pool/used' },
    settings: { path: '/ip/settings', single: true },
    services: { path: '/ip/service' },
    'dhcp-clients': { path: '/ip/dhcp-client' },
    'dhcp-servers': { path: '/ip/dhcp-server' },
    'dhcp-leases': { path: '/ip/dhcp-server/lease' },
    'dhcp-networks': { path: '/ip/dhcp-server/network' },
    'dhcp-options': { path: '/ip/dhcp-server/option' },
    'dhcp-relays': { path: '/ip/dhcp-relay' },
    dns: { path: '/ip/dns', single: true },
    'dns-static': { path: '/ip/dns/static' },
    'dns-forwarders': { path: '/ip/dns/forwarders' },
    'dns-cache': { path: '/ip/dns/cache' },
    cloud: { path: '/ip/cloud', single: true },
    upnp: { path: '/ip/upnp', single: true },
    ssh: { path: '/ip/ssh', single: true },
    'traffic-flow': { path: '/ip/traffic-flow', single: true },
    proxy: { path: '/ip/proxy', single: true },
    socks: { path: '/ip/socks', single: true },
    hotspots: { path: '/ip/hotspot' },
    'hotspot-active': { path: '/ip/hotspot/active' },
    'hotspot-users': { path: '/ip/hotspot/user' },
    vrfs: { path: '/ip/vrf' },
  },
  get_firewall: {
    filter: { path: '/ip/firewall/filter' },
    nat: { path: '/ip/firewall/nat' },
    mangle: { path: '/ip/firewall/mangle' },
    raw: { path: '/ip/firewall/raw' },
    'address-list': { path: '/ip/firewall/address-list' },
    connections: { path: '/ip/firewall/connection' },
    'connection-tracking': { path: '/ip/firewall/connection/tracking', single: true },
    'layer7-protocols': { path: '/ip/firewall/layer7-protocol' },
    'service-ports': { path: '/ip/firewall/service-port' },
  },
  get_ppp: {
    profiles: { path: '/ppp/profile' },
    secrets: { path: '/ppp/secret' },
    active: { path: '/ppp/active' },
    aaa: { path: '/ppp/aaa', single: true },
    radius: { path: '/radius' },
  },
  get_routing: {
    routes: { path: '/routing/route' },
    tables: { path: '/routing/table' },
    rules: { path: '/routing/rule' },
    'filter-rules': { path: '/routing/filter/rule' },
    'ospf-instances': { path: '/routing/ospf/instance' },
    'ospf-areas': { path: '/routing/ospf/area' },
    'ospf-interfaces': { path: '/routing/ospf/interface' },
    'ospf-interface-templates': { path: '/routing/ospf/interface-template' },
    'ospf-neighbors': { path: '/routing/ospf/neighbor' },
    'ospf-lsa': { path: '/routing/ospf/lsa' },
    'bgp-connections': { path: '/routing/bgp/connection' },
    'bgp-sessions': { path: '/routing/bgp/session' },
    'bgp-templates': { path: '/routing/bgp/template' },
    'bgp-advertisements': { path: '/routing/bgp/advertisements' },
    'bfd-sessions': { path: '/routing/bfd/session' },
    rpki: { path: '/routing/rpki' },
  },
  get_vpn: {
    wireguard: { path: '/interface/wireguard' },
    'wireguard-peers': { path: '/interface/wireguard/peers' },
    'ipsec-peers': { path: '/ip/ipsec/peer' },
    'ipsec-identities': { path: '/ip/ipsec/identity' },
    'ipsec-policies': { path: '/ip/ipsec/policy' },
    'ipsec-proposals': { path: '/ip/ipsec/proposal' },
    'ipsec-profiles': { path: '/ip/ipsec/profile' },
    'ipsec-active-peers': { path: '/ip/ipsec/active-peers' },
    'ipsec-installed-sa': { path: '/ip/ipsec/installed-sa' },
    'l2tp-server': { path: '/interface/l2tp-server/server', single: true },
    'sstp-server': { path: '/interface/sstp-server/server', single: true },
    'ovpn-server': { path: '/interface/ovpn-server/server' },
    'pptp-server': { path: '/interface/pptp-server/server', single: true },
    'pppoe-servers': { path: '/interface/pppoe-server/server' },
    'l2tp-clients': { path: '/interface/l2tp-client' },
    'sstp-clients': { path: '/interface/sstp-client' },
    'ovpn-clients': { path: '/interface/ovpn-client' },
    'pptp-clients': { path: '/interface/pptp-client' },
    'pppoe-clients': { path: '/interface/pppoe-client' },
  },
  get_wireless: {
    wifi: { path: '/interface/wifi' },
    'wifi-registrations': { path: '/interface/wifi/registration-table' },
    'wifi-configurations': { path: '/interface/wifi/configuration' },
    'wifi-security': { path: '/interface/wifi/security' },
    'wifi-channels': { path: '/interface/wifi/channel' },
    'wifi-access-list': { path: '/interface/wifi/access-list' },
    'wifi-radios': { path: '/interface/wifi/radio' },
    capsman: { path: '/interface/wifi/capsman', single: true },
    'capsman-remote-caps': { path: '/interface/wifi/capsman/remote-cap' },
    'capsman-provisioning': { path: '/interface/wifi/provisioning' },
    wireless: { path: '/interface/wireless' },
    'wireless-registrations': { path: '/interface/wireless/registration-table' },
    'wireless-security-profiles': { path: '/interface/wireless/security-profiles' },
  },
  get_ipv6: {
    addresses: { path: '/ipv6/address' },
    routes: { path: '/ipv6/route' },
    neighbors: { path: '/ipv6/neighbor' },
    settings: { path: '/ipv6/settings', single: true },
    nd: { path: '/ipv6/nd' },
    'nd-prefixes': { path: '/ipv6/nd/prefix' },
    pools: { path: '/ipv6/pool' },
    'dhcp-clients': { path: '/ipv6/dhcp-client' },
    'dhcp-servers': { path: '/ipv6/dhcp-server' },
    'dhcp-bindings': { path: '/ipv6/dhcp-server/binding' },
    'firewall-filter': { path: '/ipv6/firewall/filter' },
    'firewall-nat': { path: '/ipv6/firewall/nat' },
    'firewall-mangle': { path: '/ipv6/firewall/mangle' },
    'firewall-raw': { path: '/ipv6/firewall/raw' },
    'firewall-address-list': { path: '/ipv6/firewall/address-list' },
    'firewall-connections': { path: '/ipv6/firewall/connection' },
  },
  get_queues: {
    simple: { path: '/queue/simple' },
    tree: { path: '/queue/tree' },
    types: { path: '/queue/type' },
    interface: { path: '/queue/interface' },
  },
} as const satisfies Record<string, Record<string, Section>>;

/** A menu path: lowercase words joined by "/", e.g. /ip/firewall/raw. No record IDs or queries. */
export const MENU_PATH = /^\/?[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9.-]*)*\/?$/;

/** `ip/hotspot/` → `/ip/hotspot`. */
export function normalizeMenuPath(path: string): string {
  return `/${path.replace(/^\/+|\/+$/g, '')}`;
}

/** One sentence per tool; the section names are in the schema enum. */
const DESCRIPTIONS: Record<keyof typeof SECTIONS, string> = {
  get_system:
    'Read system state: identity, CPU/memory, clock, health, packages, users, scheduler, ' +
    'scripts, logging, NTP, SNMP, files, disks, netwatch, containers.',
  get_interfaces:
    'Read interfaces with traffic counters, ethernet, VLANs, bonding, bridges, tunnels, VRRP, ' +
    'interface lists and neighbors.',
  get_ip:
    'Read IP addresses, ARP, routes, pools, services, DHCP, DNS, cloud, UPnP, SSH, proxy, ' +
    'hotspot and VRFs.',
  get_firewall:
    'Read IPv4 firewall filter, NAT, mangle and raw rules, address lists, connections and ' +
    'connection tracking.',
  get_ppp:
    'Read PPP profiles, secrets (passwords redacted), active sessions, AAA and RADIUS servers.',
  get_routing: 'Read routing tables and rules, route filters, OSPF, BGP, BFD and RPKI state.',
  get_vpn:
    'Read WireGuard, IPsec, and L2TP/SSTP/OpenVPN/PPTP/PPPoE servers and clients. Keys redacted.',
  get_wireless:
    'Read wifi interfaces, clients, configurations, channels, access lists and CAPsMAN.',
  get_ipv6: 'Read IPv6 addresses, routes, neighbors, ND, pools, DHCPv6 and the IPv6 firewall.',
  get_queues: 'Read simple queues, queue trees, queue types and interface queues.',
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
            section: z.enum(keys),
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
    'get_menu',
    {
      description:
        'Read any RouterOS menu by path, e.g. /mpls/ldp. where filters on the device: use it for ' +
        'big tables (routes, connections). Only reads; known secret fields are redacted.',
      inputSchema: z
        .object({
          target: targetArg,
          path: z.string().regex(MENU_PATH),
          where: z.record(z.string().regex(/^[a-z0-9][a-z0-9.-]*$/), z.string()).optional(),
          limit: limitArg,
        })
        .strict(),
      annotations: READ,
    },
    async ({ target, path, where, limit }) => {
      const menu = normalizeMenuPath(path);
      const deps = { provider, transport, sessionId: randomUUID() };
      const results = await fanOut(deps, target, async (cred, d) => {
        // REST GET only ever prints: it cannot run a command such as /system/reboot.
        const records =
          where && d.transport.print
            ? await d.transport.print(cred, menu, where)
            : await d.transport.query(cred, menu);
        return page(records, limit ?? DEFAULT_LIMIT, 'start', menu);
      });
      return toolResult(results);
    },
  );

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
