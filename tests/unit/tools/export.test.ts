import { describe, expect, it } from 'vitest';
import { exportCommand, redactExport } from '../../../src/tools/export.js';

describe('exportCommand', () => {
  it.each([
    [undefined, undefined, '/export'],
    ['/ip/firewall', undefined, '/ip firewall export'],
    ['ip/firewall/', true, '/ip firewall export terse'],
  ] as const)('%s terse=%s → %s', (menu, terse, cmd) => {
    expect(exportCommand(menu, terse)).toBe(cmd);
  });
});

describe('redactExport', () => {
  it('redacts secrets under their menu header, keeps the rest', () => {
    const text = [
      '# 2026-03-23 by RouterOS 7.22.1',
      '/interface wireguard',
      'add listen-port=13231 name=wg0 private-key="aGVsbG8="',
      '/certificate',
      'add name=ca private-key=yes',
      '/ppp secret',
      'add name=alice password=hunter2 service=pppoe',
      '/interface wifi',
      'set [ find default-name=wifi1 ] security.passphrase="my wifi pass" ssid=lab',
    ].join('\n');
    expect(redactExport(text)).toBe(
      [
        '# 2026-03-23 by RouterOS 7.22.1',
        '/interface wireguard',
        'add listen-port=13231 name=wg0 private-key=[REDACTED]',
        '/certificate',
        'add name=ca private-key=yes',
        '/ppp secret',
        'add name=alice password=[REDACTED] service=pppoe',
        '/interface wifi',
        'set [ find default-name=wifi1 ] security.passphrase=[REDACTED] ssid=lab',
      ].join('\n'),
    );
  });

  it('joins wrapped lines so a value is never split', () => {
    const text = '/ppp secret\r\nadd name=alice \\\r\n    password=hunter2\r\n';
    expect(redactExport(text)).toBe('/ppp secret\nadd name=alice password=[REDACTED]\n');
  });

  it('handles escaped quotes inside values', () => {
    expect(redactExport('/radius\nadd address=10.0.0.5 secret="a \\" b" service=ppp')).toBe(
      '/radius\nadd address=10.0.0.5 secret=[REDACTED] service=ppp',
    );
  });
});

describe('redactExport review fixes', () => {
  it('applies menu rules on terse lines', () => {
    expect(
      redactExport(
        [
          '/snmp community set [ find default=yes ] name=s3cret',
          '/ip ipsec key psk add key=abc name=k1',
          '/interface bridge add name=bridge1',
        ].join('\n'),
      ),
    ).toBe(
      [
        '/snmp community set [ find default=yes ] name=[REDACTED]',
        '/ip ipsec key psk add key=[REDACTED] name=k1',
        '/interface bridge add name=bridge1',
      ].join('\n'),
    );
  });

  it('redacts secrets inside quoted script values', () => {
    expect(
      redactExport('/system script\nadd name=s source="/tool fetch user=a password=hunter2 url=x"'),
    ).toBe('/system script\nadd name=s source="/tool fetch user=a password=[REDACTED] url=x"');
  });
});
