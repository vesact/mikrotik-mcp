import { describe, expect, it } from 'vitest';
import { DIAGNOSTICS, MAX_DURATION } from '../../../src/tools/diagnostics.js';

describe('DIAGNOSTICS', () => {
  it('builds a ping with the default count', () => {
    expect(DIAGNOSTICS.ping.body({ address: '8.8.8.8' })).toEqual({
      address: '8.8.8.8',
      count: '4',
    });
  });

  it('caps durations to fit the REST timeout', () => {
    expect(DIAGNOSTICS.torch.body({ interface: 'ether1', duration: 500 })).toEqual({
      interface: 'ether1',
      duration: String(MAX_DURATION),
    });
  });

  it('uses the per-test default duration', () => {
    expect(DIAGNOSTICS['bandwidth-test'].body({ address: '10.0.0.1' }).duration).toBe('10');
    expect(DIAGNOSTICS.profile.body({}).duration).toBe('5');
  });

  it('omits optional arguments that were not given', () => {
    expect(DIAGNOSTICS.sniffer.body({})).toEqual({ duration: '5' });
    expect(DIAGNOSTICS['ip-scan'].body({ addressRange: '10.0.0.0/24' })).toEqual({
      'address-range': '10.0.0.0/24',
      duration: '5',
    });
  });

  it('declares the argument each test cannot run without', () => {
    expect(DIAGNOSTICS.ping.requires).toBe('address');
    expect(DIAGNOSTICS.torch.requires).toBe('interface');
    expect(DIAGNOSTICS['ip-scan'].requires).toBe('addressRange');
    expect(DIAGNOSTICS['speed-test'].requires).toBeUndefined();
  });
});
