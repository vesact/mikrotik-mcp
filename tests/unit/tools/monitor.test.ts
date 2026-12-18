import { describe, expect, it } from 'vitest';
import { INTERFACES, monitorBody } from '../../../src/tools/monitor.js';

describe('monitorBody', () => {
  it('builds one-shot bodies', () => {
    expect(monitorBody('traffic', 'ether1,ether2')).toEqual({
      interface: 'ether1,ether2',
      once: '',
    });
    expect(monitorBody('ethernet', 'ether2')).toEqual({ numbers: 'ether2', once: '' });
    expect(monitorBody('resource')).toEqual({ once: '' });
  });

  it('asks for interfaces when a monitor needs them', () => {
    expect(monitorBody('traffic')).toContain('needs interfaces');
  });
});

describe('INTERFACES', () => {
  it.each([
    'ether1',
    'ether1,ether2',
    'ether1 - WAN',
    '<pppoe-user>',
    'wlan1+guest',
    'sfp-sfpplus1',
  ])('accepts %j', (v) => expect(INTERFACES.test(v)).toBe(true));

  it.each(['', ',ether1', 'ether1,', 'ether1,,ether2'])('rejects %j', (v) =>
    expect(INTERFACES.test(v)).toBe(false),
  );
});
