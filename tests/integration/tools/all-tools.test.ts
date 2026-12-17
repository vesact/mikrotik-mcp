/**
 * Integration tests against a real RouterOS 7 device via MCP pipeline.
 *
 * Skip automatically if INTEGRATION_TEST_DEVICE env var is not set.
 * Usage: INTEGRATION_TEST_DEVICE=Router-01 npm run test:integration
 *
 * Requires:
 * - KEEPASS_PATH, KEEPASS_PASSWORD, KEEPASS_GROUP env vars set
 * - Real device reachable via SSH
 */

import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const device = process.env.INTEGRATION_TEST_DEVICE;
const keepassPath = process.env.KEEPASS_PATH;
const keepassPassword = process.env.KEEPASS_PASSWORD;

const shouldRun =
  device != null &&
  device.length > 0 &&
  keepassPath != null &&
  keepassPath.length > 0 &&
  keepassPassword != null &&
  keepassPassword.length > 0;

describe.skipIf(!shouldRun)('Integration: MCP tools against real device', () => {
  let server: McpServer;
  let client: McpClient;

  beforeAll(async () => {
    const { createServer } = await import('../../../src/server.js');
    server = await createServer();
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    client = new McpClient({ name: 'integration-test', version: '1.0.0' });
    await client.connect(clientT);
  });

  afterAll(async () => {
    if (client) await client.close();
    if (server) await server.close();
  });

  /** Call a tool against the test device; return its per-device results. */
  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<Array<{ success: boolean; data?: unknown; error?: string }>> {
    const res = await client.callTool({ name, arguments: { target: device, ...args } });
    const text = (res.content as Array<{ text?: string }>)[0]?.text ?? '';
    if (res.isError) throw new Error(`Tool "${name}" returned error: ${text}`);
    return JSON.parse(text);
  }

  it('lists the test device', async () => {
    const res = await client.callTool({ name: 'list_devices', arguments: {} });
    const text = (res.content as Array<{ text?: string }>)[0]?.text ?? '';
    expect(JSON.parse(text).map((d: { deviceId: string }) => d.deviceId)).toContain(device);
  });

  // Every section of every read tool, as advertised by tools/list: a section
  // added to the server is covered here without editing this file.
  it('reads every section of every get_* tool', async () => {
    const { tools } = await client.listTools();
    const failures: string[] = [];
    for (const tool of tools.filter((t) => t.name.startsWith('get_') && t.name !== 'get_logs')) {
      const sections =
        (tool.inputSchema.properties?.section as { enum?: string[] } | undefined)?.enum ?? [];
      for (const section of sections) {
        const [result] = await callTool(tool.name, { section });
        if (!result?.success) failures.push(`${tool.name}/${section}: ${result?.error}`);
      }
    }
    // lcd and some hardware menus are absent on CHR; report them all at once.
    expect(failures.filter((f) => !f.startsWith('get_system/lcd'))).toEqual([]);
  });

  it('reads the newest log entries', async () => {
    const [result] = await callTool('get_logs', { limit: 5 });
    expect(result.success).toBe(true);
    const page = result.data as { total: number; items: unknown[] };
    expect(page.items.length).toBeLessThanOrEqual(5);
  });

  it('redacts PPP passwords coming back over REST', async () => {
    const [result] = await callTool('get_ppp', { section: 'secrets' });
    expect(result.success).toBe(true);
    const page = result.data as { items: Array<Record<string, string>> };
    for (const item of page.items) {
      if (item.password) expect(item.password).toBe('[REDACTED]');
    }
  });
});
