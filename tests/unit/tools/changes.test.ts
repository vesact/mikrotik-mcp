import { describe, expect, it } from 'vitest';
import {
  changeSchema,
  revertCli,
  rollbackMarker,
  toCli,
  toRequest,
  validateChange,
} from '../../../src/tools/changes.js';

describe('validateChange', () => {
  it.each([
    [{ path: '/ip/address', action: 'add', id: '*1', values: { address: 'x' } }, 'do not pass id'],
    [{ path: '/ip/address', action: 'add' }, 'add needs values'],
    [{ path: '/ip/address', action: 'set', id: '*1' }, 'set needs values'],
    [{ path: '/ip/address', action: 'remove' }, 'needs the record id'],
    [{ path: '/ip/address', action: 'disable', id: '*1', values: { a: 'b' } }, 'takes no values'],
  ] as const)('rejects %j', (change, message) => {
    expect(validateChange(change)).toContain(message);
  });

  it.each([
    { path: '/ip/address', action: 'add', values: { address: '10.0.0.2/24', interface: 'ether2' } },
    { path: '/system/identity', action: 'set', values: { name: 'core-1' } },
    { path: '/ip/address', action: 'remove', id: '*1' },
  ] as const)('accepts %j', (change) => {
    expect(validateChange(change)).toBeUndefined();
  });
});

describe('changeSchema', () => {
  it('rejects record ids, queries and unknown keys', () => {
    const base = { target: 'R1', path: '/ip/address', action: 'remove' };
    expect(changeSchema.safeParse({ ...base, id: '1' }).success).toBe(false);
    expect(changeSchema.safeParse({ ...base, id: '*1', force: true }).success).toBe(false);
    expect(changeSchema.safeParse({ ...base, path: '/ip/address/*1', id: '*1' }).success).toBe(
      false,
    );
    expect(changeSchema.safeParse({ ...base, id: '*1F' }).success).toBe(true);
  });

  it('rejects field names that are not CLI words', () => {
    const base = { target: 'R1', path: '/ip/address', action: 'add' };
    expect(changeSchema.safeParse({ ...base, values: { 'bad key': 'x' } }).success).toBe(false);
    expect(changeSchema.safeParse({ ...base, values: { '.id': '*1' } }).success).toBe(false);
  });
});

describe('toCli', () => {
  it('renders add with quoted values', () => {
    expect(
      toCli({
        path: '/ip/address',
        action: 'add',
        values: { address: '10.0.0.2/24', comment: 'lab uplink' },
      }),
    ).toBe('/ip address add address=10.0.0.2/24 comment="lab uplink"');
  });

  it('redacts secret values', () => {
    expect(
      toCli({ path: '/ppp/secret', action: 'add', values: { name: 'u', password: 'p@ss word' } }),
    ).toBe('/ppp secret add name=u password=[REDACTED]');
    expect(
      toCli({
        path: '/interface/wireguard',
        action: 'set',
        id: '*2',
        values: { 'private-key': 'k' },
      }),
    ).toBe('/interface wireguard set *2 private-key=[REDACTED]');
  });

  it('escapes quotes and variables', () => {
    expect(toCli({ path: '/system/note', action: 'set', values: { note: 'say "hi" $x' } })).toBe(
      '/system note set note="say \\"hi\\" \\$x"',
    );
  });
});

describe('toRequest', () => {
  it('maps each action to its REST call', () => {
    expect(toRequest({ path: 'ip/address', action: 'add', values: { a: '1' } })).toEqual({
      path: '/ip/address',
      method: 'PUT',
      body: { a: '1' },
    });
    expect(toRequest({ path: '/ip/address', action: 'set', id: '*1', values: { a: '1' } })).toEqual(
      {
        path: '/ip/address/*1',
        method: 'PATCH',
        body: { a: '1' },
      },
    );
    expect(toRequest({ path: '/system/identity', action: 'set', values: { name: 'x' } })).toEqual({
      path: '/system/identity/set',
      method: 'POST',
      body: { name: 'x' },
    });
    expect(toRequest({ path: '/ip/address', action: 'remove', id: '*1' })).toEqual({
      path: '/ip/address/*1',
      method: 'DELETE',
    });
    expect(toRequest({ path: '/ip/address', action: 'disable', id: '*1' })).toEqual({
      path: '/ip/address/*1',
      method: 'PATCH',
      body: { disabled: 'yes' },
    });
  });
});

describe('review fixes', () => {
  it('refuses a record id with several target devices', () => {
    const c = { path: '/ip/firewall/filter', action: 'remove', id: '*3' } as const;
    expect(validateChange(c, 'all')).toContain('local to one device');
    expect(validateChange(c, 'R1,R2')).toContain('local to one device');
    expect(validateChange(c, 'R1')).toBeUndefined();
    // add and one-record sets carry no id, so a fleet target is fine.
    expect(
      validateChange({ path: '/system/note', action: 'set', values: { note: 'x' } }, 'all'),
    ).toBeUndefined();
  });

  it('escapes newlines and tabs in the CLI preview', () => {
    expect(
      toCli({ path: '/system/script', action: 'set', id: '*1', values: { source: 'a\nb\tc' } }),
    ).toBe('/system script set *1 source="a\\nb\\tc"');
  });
});

describe('rollback', () => {
  it('refuses rollback for remove and for secret fields', () => {
    expect(
      validateChange({ path: '/ip/address', action: 'remove', id: '*1', rollbackMinutes: 2 }),
    ).toContain('disable it with rollback');
    expect(
      validateChange({
        path: '/ppp/secret',
        action: 'set',
        id: '*1',
        values: { password: 'x' },
        rollbackMinutes: 2,
      }),
    ).toContain('password');
  });

  it('reverts a set to the previous values', () => {
    expect(
      revertCli(
        {
          path: '/ip/address',
          action: 'set',
          id: '*3',
          values: { comment: 'new', disabled: 'yes' },
        },
        { comment: 'old note', disabled: 'false' },
        'n',
      ),
    ).toBe('/ip address set *3 comment="old note" disabled=false');
  });

  it('reverts a one-record menu without an id', () => {
    expect(
      revertCli(
        { path: '/system/identity', action: 'set', values: { name: 'b' } },
        { name: 'a' },
        'n',
      ),
    ).toBe('/system identity set name=a');
  });

  it('reverts enable/disable to the previous state', () => {
    expect(
      revertCli(
        { path: '/ip/firewall/filter', action: 'disable', id: '*7' },
        { disabled: 'false' },
        'n',
      ),
    ).toBe('/ip firewall filter set *7 disabled=no');
  });

  it('reverts an add by the comment marker', () => {
    expect(
      revertCli(
        { path: '/ip/firewall/filter', action: 'add', values: { chain: 'input', action: 'drop' } },
        undefined,
        'mcp-rollback-1a2b3c4d',
      ),
    ).toBe(
      `/ip firewall filter remove [find where comment~"${rollbackMarker('mcp-rollback-1a2b3c4d')}"]`,
    );
  });
});
