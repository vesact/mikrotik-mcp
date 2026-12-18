import { describe, expect, it, vi } from 'vitest';
import { REDACTED } from '../../../src/tools/output.js';
import { MENU_PATH, normalizeMenuPath, readSection, SECTIONS } from '../../../src/tools/read.js';
import type { DeviceCredential, DeviceTransport } from '../../../src/types/index.js';

const cred: DeviceCredential = {
  deviceId: 'R1',
  username: 'admin',
  password: 'pw',
  hostname: '192.0.2.1',
  notes: '',
};

function transportReturning(records: Record<string, string>[]): DeviceTransport {
  return { query: vi.fn().mockResolvedValue(records), execute: vi.fn(), raw: vi.fn() };
}

describe('SECTIONS', () => {
  it('maps every section to a RouterOS REST path', () => {
    for (const sections of Object.values(SECTIONS)) {
      for (const section of Object.values(sections)) {
        expect(section.path).toMatch(/^\/[a-z0-9/-]+$/);
      }
    }
  });

  // Sections are public API: a 4.x release may add sections, never drop or rename one.
  const V4_0_SECTIONS: Record<string, string[]> = {
    get_system: [
      'identity',
      'resource',
      'clock',
      'health',
      'routerboard',
      'watchdog',
      'packages',
      'license',
      'history',
      'note',
      'lcd',
      'certificates',
      'users',
      'scheduler',
      'scripts',
      'logging',
      'ntp',
      'snmp',
      'files',
      'netwatch',
    ],
    get_interfaces: [
      'interfaces',
      'list-members',
      'bridges',
      'bridge-ports',
      'bridge-vlans',
      'bridge-hosts',
      'neighbors',
    ],
    get_ip: [
      'addresses',
      'arp',
      'routes',
      'pools',
      'settings',
      'services',
      'dhcp-clients',
      'dhcp-servers',
      'dhcp-leases',
      'dhcp-networks',
      'dns',
      'dns-static',
    ],
    get_firewall: ['filter', 'nat', 'mangle', 'address-list', 'connections'],
    get_ppp: ['profiles', 'secrets', 'active', 'aaa', 'radius'],
  };

  it('keeps every 4.0 section name', () => {
    for (const [tool, names] of Object.entries(V4_0_SECTIONS)) {
      const sections = SECTIONS[tool as keyof typeof SECTIONS] as Record<string, { path: string }>;
      for (const name of names) expect(sections, `${tool}/${name}`).toHaveProperty(name);
    }
  });

  it('maps each RouterOS path to one section only', () => {
    const paths = Object.values(SECTIONS).flatMap((s) => Object.values(s).map((x) => x.path));
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe('readSection', () => {
  it('returns the first record of a single-record menu, cleaned', async () => {
    const t = transportReturning([{ '.nextid': '*2', name: 'core-1' }]);
    expect(await readSection(t, cred, SECTIONS.get_system.identity, 100)).toEqual({
      name: 'core-1',
    });
    expect(t.query).toHaveBeenCalledWith(cred, '/system/identity');
  });

  it('returns an empty object when a single-record menu is empty', async () => {
    expect(await readSection(transportReturning([]), cred, SECTIONS.get_ip.dns, 100)).toEqual({});
  });

  it('pages a list menu and redacts PPP passwords', async () => {
    const t = transportReturning([
      { '.id': '*1', name: 'alice', password: 'a-pass' },
      { '.id': '*2', name: 'bob', password: 'b-pass' },
    ]);
    expect(await readSection(t, cred, SECTIONS.get_ppp.secrets, 1)).toEqual({
      total: 2,
      truncated: true,
      items: [{ '.id': '*1', name: 'alice', password: REDACTED }],
    });
  });

  it('redacts RADIUS shared secrets', async () => {
    const t = transportReturning([{ address: '10.0.0.5', secret: 'radius-key' }]);
    const out = (await readSection(t, cred, SECTIONS.get_ppp.radius, 10)) as {
      items: Record<string, string>[];
    };
    expect(out.items[0].secret).toBe(REDACTED);
  });
});

describe('get_menu path rules', () => {
  it.each(['/ip/hotspot/walled-garden', 'mpls/ldp', '/routing/bgp/vpn/', '/interface/6to4'])(
    'accepts %s',
    (p) => expect(MENU_PATH.test(p)).toBe(true),
  );

  it.each([
    '/ip/address/*1',
    '/ip/address?.proplist=address',
    '/ip/../user',
    '',
    '/IP/Address',
    '/ip address',
  ])('rejects %j', (p) => expect(MENU_PATH.test(p)).toBe(false));

  it('normalizes slashes', () => {
    expect(normalizeMenuPath('ip/hotspot/')).toBe('/ip/hotspot');
  });
});
