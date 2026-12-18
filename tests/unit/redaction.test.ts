import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isSecretField, menuOf, REDACTED, redactSecrets } from '../../src/redaction.js';

/**
 * Every settable field on RouterOS 7.22.1 whose name looks credential-like,
 * classified by hand (see the fixture's `source`). A new rule must keep all of
 * them right; a new RouterOS version is checked by regenerating the fixture.
 */
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/routeros-secret-fields.json', import.meta.url), 'utf8'),
) as { fields: Array<{ menu: string; field: string; secret: boolean }> };

describe('isSecretField against the RouterOS 7.22.1 field inventory', () => {
  it.each(fixture.fields.map((f) => [f.menu, f.field, f.secret] as const))(
    '%s %s → secret: %s',
    (menu, field, secret) => {
      expect(isSecretField(field, menu)).toBe(secret);
    },
  );
});

describe('menu-specific rules', () => {
  it('redacts the WireGuard private key but keeps the certificate private-key flag', () => {
    expect(redactSecrets({ 'private-key': 'aGVsbG8=' }, '/interface/wireguard')).toEqual({
      'private-key': REDACTED,
    });
    expect(redactSecrets({ 'private-key': 'true' }, '/certificate')).toEqual({
      'private-key': 'true',
    });
  });

  it('redacts dotted wifi fields', () => {
    expect(
      redactSecrets({ 'security.passphrase': 'wifi-pass', ssid: 'lab' }, '/interface/wifi'),
    ).toEqual({ 'security.passphrase': REDACTED, ssid: 'lab' });
  });

  it('redacts the SNMP trap community already readable through get_system snmp', () => {
    expect(redactSecrets({ 'trap-community': 'private', enabled: 'true' }, '/snmp')).toEqual({
      'trap-community': REDACTED,
      enabled: 'true',
    });
  });

  it('applies only the field-name rule without a path', () => {
    expect(redactSecrets({ key: 'psk', password: 'x' })).toEqual({
      key: 'psk',
      password: REDACTED,
    });
  });

  it('keeps empty values empty', () => {
    expect(redactSecrets({ 'private-key': '' }, '/interface/wireguard')).toEqual({
      'private-key': '',
    });
  });
});

describe('menuOf', () => {
  it.each([
    ['/ip/ipsec/key/psk', '/ip/ipsec/key/psk'],
    ['ip/ipsec/key/psk/', '/ip/ipsec/key/psk'],
    ['/interface/wireguard/*1A', '/interface/wireguard'],
    ['/snmp?.proplist=trap-community', '/snmp'],
  ])('%s → %s', (path, menu) => {
    expect(menuOf(path)).toBe(menu);
  });
});

describe('review fixes', () => {
  it('applies a menu rule to a record addressed by name below it', () => {
    expect(redactSecrets({ 'private-key': 'aGVsbG8=' }, '/interface/wireguard/wg0')).toEqual({
      'private-key': REDACTED,
    });
    expect(redactSecrets({ name: 'public' }, '/snmp/community/public')).toEqual({ name: REDACTED });
    // ...but not to a sibling menu whose name only shares a prefix.
    expect(redactSecrets({ 'private-key': 'true' }, '/certificate/ca')).toEqual({
      'private-key': 'true',
    });
  });

  it('redacts IPsec SA encryption keys', () => {
    expect(isSecretField('enc-key', '/ip/ipsec/installed-sa')).toBe(true);
    expect(isSecretField('auth-key', '/ip/ipsec/installed-sa')).toBe(true);
  });

  it('redacts legacy wireless keys', () => {
    for (const f of [
      'static-key-0',
      'static-key-3',
      'static-sta-private-key',
      'management-protection-key',
    ]) {
      expect(isSecretField(f, '/interface/wireless/security-profiles'), f).toBe(true);
    }
    expect(isSecretField('wpa2-pre-shared-key', '/interface/wireless/security-profiles')).toBe(
      true,
    );
    expect(isSecretField('private-pre-shared-key', '/interface/wireless/access-list')).toBe(true);
  });

  it('redacts container environment values', () => {
    expect(redactSecrets({ name: 'DB_PASSWORD', value: 's3cret' }, '/container/envs')).toEqual({
      name: 'DB_PASSWORD',
      value: REDACTED,
    });
  });
});
