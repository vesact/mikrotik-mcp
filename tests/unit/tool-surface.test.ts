/**
 * Contract test for the advertised tool surface.
 *
 * Starts the real server (env credential provider, mocked transports), reads
 * tools/list as a client sees it, and holds it to the budgets below. Then
 * calls every tool, and every section of every get_* tool, so nothing is
 * advertised that cannot run.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const rows = [
  { '.id': '*1', '.nextid': '*2', name: 'ether1', topics: 'system,info', password: 'leak' },
];

vi.mock('../../src/rest/rest-transport.js', () => ({
  RestTransportImpl: class {
    query = vi.fn(async () => rows);
    execute = vi.fn(async () => [{ status: 'done' }]);
    raw = vi.fn(async () => '{}');
  },
}));

vi.mock('../../src/ssh/ssh-transport.js', () => ({
  SshTransportImpl: class {
    query = vi.fn();
    execute = vi.fn();
    raw = vi.fn(async () => 'name: core-1');
  },
}));

import { createServer } from '../../src/server.js';
import { SECTIONS } from '../../src/tools/read.js';

/** Budgets from the MCP tool-surface audit (Dec 2026). */
const MAX_TOOLS = 25;
/** 6k tokens at a conservative 3 bytes per token (JSON tokenizes densely). */
const MAX_TOOLS_LIST_BYTES = 18_000;
const MAX_DESCRIPTION = 250;

const ENV = {
  CREDENTIAL_PROVIDER: 'env',
  DEVICE_ID: 'R1',
  DEVICE_HOST: '192.0.2.1',
  DEVICE_PASSWORD: 'device-pass',
};

async function connect(options?: { readOnly?: boolean }): Promise<Client> {
  const server = await createServer(options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'surface-test', version: '0' });
  await client.connect(clientSide);
  return client;
}

function enumOf(tool: Tool, prop: string): string[] {
  const schema = tool.inputSchema.properties?.[prop] as { enum?: string[] } | undefined;
  return schema?.enum ?? [];
}

/** Arguments that satisfy every test of run_diagnostic and every other tool. */
const FULL_ARGS: Record<string, Record<string, unknown>> = {
  get_menu: { path: '/mpls/ldp' },
  export_config: { menu: '/ip/firewall' },
  monitor_live: { kind: 'traffic', interfaces: 'ether1' },
  preview_change: { path: '/ip/address', action: 'set', id: '*1', values: { comment: 'x' } },
  apply_change: { path: '/ip/address', action: 'set', id: '*1', values: { comment: 'x' } },
  run_command: { command: '/system identity print' },
  run_diagnostic: { address: '192.0.2.9', interface: 'ether1', addressRange: '192.0.2.0/24' },
  fetch_file: { url: 'https://example.com/a.rsc' },
  send_wol: { mac: '00:11:22:33:44:55' },
  generate_traffic: { interface: 'ether1' },
};

describe('tool surface', () => {
  let client: Client;
  let tools: Tool[];

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    client = await connect();
    tools = (await client.listTools()).tools;
  });

  afterAll(async () => {
    await client.close();
    for (const key of Object.keys(ENV)) delete process.env[key];
  });

  it(`advertises at most ${MAX_TOOLS} tools`, () => {
    expect(tools.length).toBeLessThanOrEqual(MAX_TOOLS);
  });

  it(`keeps tools/list under ${MAX_TOOLS_LIST_BYTES} bytes`, () => {
    expect(JSON.stringify({ tools }).length).toBeLessThan(MAX_TOOLS_LIST_BYTES);
  });

  it('names tools verb_noun in snake_case', () => {
    for (const t of tools) expect(t.name).toMatch(/^[a-z]+(_[a-z0-9]+)+$/);
  });

  it(`keeps descriptions under ${MAX_DESCRIPTION} characters`, () => {
    for (const t of tools) {
      expect(t.description?.length ?? 0, t.name).toBeGreaterThan(0);
      expect(t.description?.length ?? 0, t.name).toBeLessThanOrEqual(MAX_DESCRIPTION);
    }
  });

  it('sets all four behaviour hints on every tool', () => {
    for (const t of tools) {
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        expect(
          typeof t.annotations?.[hint as keyof typeof t.annotations],
          `${t.name}.${hint}`,
        ).toBe('boolean');
      }
    }
  });

  it('marks exactly the configuration-changing tools as destructive', () => {
    const destructive = tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name);
    expect(destructive.sort()).toEqual(['apply_change', 'fetch_file', 'run_command']);
  });

  it('uses flat, strict input schemas', () => {
    for (const t of tools) {
      const schema = t.inputSchema as Record<string, unknown>;
      expect(schema.type, t.name).toBe('object');
      expect(schema.additionalProperties, t.name).toBe(false);
      expect(schema.anyOf ?? schema.oneOf ?? schema.allOf, t.name).toBeUndefined();
      expect(schema.$schema, t.name).toBeUndefined();
    }
  });

  it('rejects unknown arguments instead of ignoring them', async () => {
    const res = await client.callTool({
      name: 'get_system',
      arguments: { target: 'R1', section: 'identity', bogus: true },
    });
    expect(res.isError).toBe(true);
  });

  it('sends instructions that name the registered tools', () => {
    const text = client.getInstructions() ?? '';
    expect(text).toContain('list_devices');
    expect(text).toContain('run_command');
  });

  it('runs every section of every get_* tool, redacted and capped', async () => {
    let calls = 0;
    for (const t of tools.filter(
      (x) => x.name.startsWith('get_') && !['get_logs', 'get_menu'].includes(x.name),
    )) {
      for (const section of enumOf(t, 'section')) {
        const res = await client.callTool({ name: t.name, arguments: { target: 'R1', section } });
        expect(res.isError, `${t.name}/${section}`).toBeFalsy();
        const text = (res.content as Array<{ text: string }>)[0].text;
        const [result] = JSON.parse(text);
        expect(result.success, `${t.name}/${section}`).toBe(true);
        expect(text).not.toContain('leak');
        expect(text).not.toContain('.nextid');
        calls++;
      }
    }
    expect(calls).toBe(
      Object.values(SECTIONS).reduce((n, sections) => n + Object.keys(sections).length, 0),
    );
  });

  it('runs every other advertised tool', async () => {
    const others = tools.filter(
      (t) => !t.name.startsWith('get_') || ['get_logs', 'get_menu'].includes(t.name),
    );
    let calls = 0;
    for (const t of others) {
      const variants = t.name === 'run_diagnostic' ? enumOf(t, 'test') : [undefined];
      for (const test of variants) {
        const args: Record<string, unknown> =
          t.name === 'list_devices' ? {} : { target: 'R1', ...FULL_ARGS[t.name] };
        if (test) args.test = test;
        const res = await client.callTool({ name: t.name, arguments: args });
        expect(res.isError, `${t.name} ${test ?? ''}`).toBeFalsy();
        calls++;
      }
    }
    // list_devices, get_logs, get_menu, preview_change, apply_change, export_config,
    // monitor_live, run_command, 9 diagnostics, fetch_file, send_wol, generate_traffic
    expect(calls).toBe(20);
  });

  it('reports a missing required argument for a diagnostic as a tool error', async () => {
    const res = await client.callTool({
      name: 'run_diagnostic',
      arguments: { target: 'R1', test: 'ping' },
    });
    expect(res.isError).toBe(true);
    expect((res.content as Array<{ text: string }>)[0].text).toContain('address');
  });

  it('never returns the device password from list_devices', async () => {
    const res = await client.callTool({ name: 'list_devices', arguments: {} });
    expect(JSON.stringify(res)).not.toContain('device-pass');
  });

  describe('read-only', () => {
    afterEach(() => {
      delete process.env.READ_ONLY;
    });

    it('exposes exactly the tools annotated read-only, and says so', async () => {
      const ro = await connect({ readOnly: true });
      const names = (await ro.listTools()).tools.map((t) => t.name).sort();
      const expected = tools
        .filter((t) => t.annotations?.readOnlyHint)
        .map((t) => t.name)
        .sort();
      expect(names).toEqual(expected);
      expect(ro.getInstructions()).toContain('read-only');
      expect(ro.getInstructions()).not.toContain('run_command');
      await ro.close();
    });
  });
});

describe('tool surface with TRACE_FILE (intent + send_feedback + tracing)', () => {
  let dir: string;
  let file: string;
  let client: Client;
  let tools: Tool[];

  const lines = (): Array<Record<string, unknown>> =>
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mikrotik-trace-'));
    file = join(dir, 'traces.jsonl');
    Object.assign(process.env, ENV, { TRACE_FILE: file });
    client = await connect();
    tools = (await client.listTools()).tools;
  });

  afterAll(async () => {
    await client.close();
    for (const key of [...Object.keys(ENV), 'TRACE_FILE']) delete process.env[key];
    rmSync(dir, { recursive: true, force: true });
  });

  it('stays within the budgets', () => {
    expect(tools.length).toBeLessThanOrEqual(MAX_TOOLS);
    expect(JSON.stringify({ tools }).length).toBeLessThan(MAX_TOOLS_LIST_BYTES);
  });

  it('adds an optional intent argument to every tool, keeping schemas strict', () => {
    for (const t of tools) {
      expect(t.inputSchema.properties, t.name).toHaveProperty('intent');
      expect(t.inputSchema.required ?? [], t.name).not.toContain('intent');
      expect((t.inputSchema as Record<string, unknown>).additionalProperties, t.name).toBe(false);
    }
  });

  it('tells the agent to use intent and send_feedback', () => {
    expect(client.getInstructions()).toContain('send_feedback');
  });

  it('traces a successful call with its intent, without device data', async () => {
    await client.callTool({
      name: 'get_ppp',
      arguments: { target: 'R1', section: 'secrets', intent: 'audit VPN users' },
    });
    const call = lines().at(-1);
    expect(call).toMatchObject({
      type: 'call',
      tool: 'get_ppp',
      intent: 'audit VPN users',
      args: { target: 'R1', section: 'secrets' },
      ok: true,
      devices: { ok: 1, failed: 0, errors: [] },
    });
    expect(JSON.stringify(call)).not.toContain('ether1');
  });

  it('traces list_devices as a success (its rows are not fan-out results)', async () => {
    await client.callTool({ name: 'list_devices', arguments: {} });
    expect(lines().at(-1)).toMatchObject({ tool: 'list_devices', ok: true });
  });

  it('traces calls the SDK rejects before any handler runs', async () => {
    await client.callTool({ name: 'get_system', arguments: { target: 'R1', section: 'nope' } });
    expect(lines().at(-1)).toMatchObject({ tool: 'get_system', ok: false });
    await client.callTool({ name: 'get_routes', arguments: { target: 'R1' } });
    expect(lines().at(-1)).toMatchObject({ tool: 'get_routes', ok: false });
    expect(String(lines().at(-1)?.error)).toContain('not found');
  });

  it('redacts secrets nested in values before writing the trace', async () => {
    await client.callTool({
      name: 'preview_change',
      arguments: {
        target: 'R1',
        path: '/ppp/secret',
        action: 'add',
        values: { name: 'u', password: 'hunter2' },
      },
    });
    const line = lines().at(-1);
    expect(line).toMatchObject({
      tool: 'preview_change',
      args: { values: { name: 'u', password: '[REDACTED]' } },
    });
    expect(JSON.stringify(line)).not.toContain('hunter2');
  });

  it('records feedback as its own line', async () => {
    const res = await client.callTool({
      name: 'send_feedback',
      arguments: { kind: 'missing', tool: 'get_ip', message: 'no IPv6 routes section' },
    });
    expect(res.isError).toBeFalsy();
    expect(lines().at(-1)).toMatchObject({
      type: 'feedback',
      kind: 'missing',
      tool: 'get_ip',
      message: 'no IPv6 routes section',
    });
  });

  it('keeps send_feedback in read-only mode', async () => {
    const ro = await connect({ readOnly: true });
    const names = (await ro.listTools()).tools.map((t) => t.name);
    expect(names).toContain('send_feedback');
    expect(names).not.toContain('run_command');
    await ro.close();
  });
});
