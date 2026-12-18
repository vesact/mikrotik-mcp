import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { registerChangeTools, revertCli, rollbackScript } from '../../../src/tools/changes.js';
import type { CredentialProvider, DeviceTransport } from '../../../src/types/index.js';
import { RestError } from '../../../src/types/index.js';

const provider: CredentialProvider = {
  listDevices: async () => [],
  resolveCredentials: async (deviceId) => ({
    deviceId,
    username: 'admin',
    password: 'x',
    hostname: '192.0.2.1',
    notes: '',
  }),
};

type Handler = (
  args: Record<string, unknown>,
  extra: unknown,
) => Promise<{ content: { text: string }[] }>;

/** apply_change wired to a fake transport; returns the parsed per-device result. */
async function apply(transport: DeviceTransport, args: Record<string, unknown>) {
  const server = new McpServer({ name: 't', version: '0' });
  registerChangeTools(server, provider, transport);
  const tools = (server as unknown as { _registeredTools: Record<string, { handler: Handler }> })
    ._registeredTools;
  const res = await tools.apply_change.handler({ target: 'R1', ...args }, {});
  return JSON.parse(res.content[0].text)[0] as {
    success: boolean;
    error?: string;
    data?: Record<string, unknown>;
  };
}

const setNote = {
  path: '/system/note',
  action: 'set',
  values: { note: 'new' },
  rollbackMinutes: 2,
};

function fakeTransport(changeError?: Error, deleteError?: Error, readBackError?: Error) {
  let reads = 0;
  const execute = vi.fn(async (_c, path: string, _b, opts?: { method?: string }) => {
    if (path === '/system/scheduler') return { '.id': '*9' };
    if (opts?.method === 'DELETE') {
      if (deleteError) throw deleteError;
      return undefined;
    }
    if (changeError) throw changeError;
    return [];
  });
  const query = vi.fn(async () => {
    reads++;
    if (reads > 1 && readBackError) throw readBackError;
    return [{ note: 'old' }];
  });
  return { transport: { query, execute, raw: vi.fn() } as unknown as DeviceTransport, execute };
}

describe('apply_change rollback failure handling', () => {
  it('drops the scheduler when RouterOS rejects the change (4xx)', async () => {
    const { transport, execute } = fakeTransport(new RestError('R1', 400, 'invalid value'));
    const r = await apply(transport, setNote);
    expect(r.success).toBe(false);
    expect(r.error).toContain('invalid value');
    expect(execute).toHaveBeenCalledWith(expect.anything(), '/system/scheduler/*9', undefined, {
      method: 'DELETE',
    });
  });

  it('keeps the scheduler armed when the outcome is unknown (timeout, dropped connection)', async () => {
    const { transport, execute } = fakeTransport(new RestError('R1', 0, 'Request timed out'));
    const r = await apply(transport, setNote);
    expect(r.error).toContain('may have been applied');
    expect(r.error).toContain('*9');
    expect(execute).not.toHaveBeenCalledWith(expect.anything(), '/system/scheduler/*9', undefined, {
      method: 'DELETE',
    });
  });

  it('keeps the original error and names the scheduler when its removal fails', async () => {
    const { transport } = fakeTransport(
      new RestError('R1', 400, 'invalid value'),
      new Error('ECONNRESET'),
    );
    const r = await apply(transport, setNote);
    expect(r.error).toContain('invalid value');
    expect(r.error).toContain('*9');
    expect(r.error).toContain('ECONNRESET');
  });

  it('still returns the rollback when reading the result back fails', async () => {
    const { transport } = fakeTransport(undefined, undefined, new Error('read timeout'));
    const r = await apply(transport, setNote);
    expect(r.success).toBe(true);
    expect(r.data?.readError).toContain('read timeout');
    expect(r.data?.rollback).toMatchObject({ confirm: { id: '*9' } });
  });
});

describe('revertCli refuses what it cannot restore', () => {
  it('refuses a field that had no value', () => {
    expect(() =>
      revertCli(
        { path: '/interface/ethernet', action: 'set', id: '*1', values: { l2mtu: '1600' } },
        { name: 'ether1' },
        'n',
      ),
    ).toThrow('no value before');
  });

  it('refuses enable/disable when the state is not reported', () => {
    expect(() =>
      revertCli({ path: '/x', action: 'disable', id: '*1' }, { name: 'a' }, 'n'),
    ).toThrow('enabled state');
  });
});

describe('rollbackScript', () => {
  it('removes the scheduler before trying the revert', () => {
    expect(rollbackScript('mcp-rollback-1', '/system note set note=old')).toBe(
      '/system scheduler remove [find name="mcp-rollback-1"]; ' +
        ':do { /system note set note=old } on-error={ :log warning "mikrotik-mcp: mcp-rollback-1 could not undo the change" }',
    );
  });
});
