import { describe, expect, it } from 'vitest';
import {
  capText,
  cleanRecord,
  page,
  REDACTED,
  toolError,
  toolResult,
} from '../../../src/tools/output.js';

describe('cleanRecord', () => {
  it('redacts credential fields', () => {
    expect(
      cleanRecord({
        name: 'vpn-user',
        password: 'hunter2',
        secret: 's3cr3t',
        'ipsec-secret': 'k',
        'wpa2-pre-shared-key': 'wifi',
        passphrase: 'p',
      }),
    ).toEqual({
      name: 'vpn-user',
      password: REDACTED,
      secret: REDACTED,
      'ipsec-secret': REDACTED,
      'wpa2-pre-shared-key': REDACTED,
      passphrase: REDACTED,
    });
  });

  it('keeps empty credential fields empty, so "no password set" stays visible', () => {
    expect(cleanRecord({ password: '' })).toEqual({ password: '' });
  });

  it('leaves flags that only look like secrets alone', () => {
    expect(cleanRecord({ 'private-key': 'true', 'use-ipsec': 'no' })).toEqual({
      'private-key': 'true',
      'use-ipsec': 'no',
    });
  });

  it('drops internal REST metadata but keeps .id', () => {
    expect(cleanRecord({ '.id': '*1', '.nextid': '*2', '.about': 'x', name: 'ether1' })).toEqual({
      '.id': '*1',
      name: 'ether1',
    });
  });
});

describe('page', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ n: String(i) }));

  it('reports an untruncated list', () => {
    expect(page(rows, 10)).toEqual({ total: 5, truncated: false, items: rows });
  });

  it('keeps the first rows by default', () => {
    expect(page(rows, 2)).toEqual({ total: 5, truncated: true, items: [{ n: '0' }, { n: '1' }] });
  });

  it('keeps the last rows when asked (newest log entries)', () => {
    expect(page(rows, 2, 'end').items).toEqual([{ n: '3' }, { n: '4' }]);
  });

  it('cleans every returned row', () => {
    expect(page([{ password: 'x' }], 1).items).toEqual([{ password: REDACTED }]);
  });
});

describe('capText', () => {
  it('returns short text unchanged', () => {
    expect(capText('abc', 10)).toBe('abc');
  });

  it('cuts long text and says how much was cut', () => {
    expect(capText('abcdefghij', 4)).toBe(
      'abcd\n[truncated: 6 more characters; narrow the command]',
    );
  });
});

describe('toolResult / toolError', () => {
  it('serialises compactly', () => {
    expect(toolResult([{ a: 1 }]).content).toEqual([{ type: 'text', text: '[{"a":1}]' }]);
  });

  it('flags errors', () => {
    expect(toolError('nope')).toEqual({ content: [{ type: 'text', text: 'nope' }], isError: true });
  });
});
