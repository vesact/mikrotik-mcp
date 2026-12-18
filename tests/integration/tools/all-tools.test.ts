/**
 * Integration tests against a real RouterOS 7 device through the full MCP pipeline.
 *
 * Two ways to point it at a device; it skips when neither is set:
 * - TEST_DEVICE_1_HOST/_USER/_PASS/_PORT/_SCHEME (same as the endpoint tests,
 *   see .env.test.example): uses the env credential provider.
 * - INTEGRATION_TEST_DEVICE plus KEEPASS_PATH/KEEPASS_PASSWORD/KEEPASS_GROUP:
 *   uses a KeePass vault entry.
 */

import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const envHost = process.env.TEST_DEVICE_1_HOST;
if (envHost && !process.env.INTEGRATION_TEST_DEVICE) {
  Object.assign(process.env, {
    CREDENTIAL_PROVIDER: 'env',
    DEVICE_ID: 'test-device-1',
    DEVICE_HOST: envHost,
    DEVICE_USER: process.env.TEST_DEVICE_1_USER ?? 'admin',
    DEVICE_PASSWORD: process.env.TEST_DEVICE_1_PASS ?? '',
    ROUTEROS_REST_PORT: process.env.TEST_DEVICE_1_PORT ?? '80',
    ROUTEROS_REST_SCHEME: process.env.TEST_DEVICE_1_SCHEME ?? 'http',
  });
}

const device =
  envHost && !process.env.INTEGRATION_TEST_DEVICE
    ? 'test-device-1'
    : process.env.INTEGRATION_TEST_DEVICE;
const shouldRun =
  !!device && (!!envHost || (!!process.env.KEEPASS_PATH && !!process.env.KEEPASS_PASSWORD));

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
    // Sections that need hardware or a package the device may lack. Listed by
    // name: filtering on the error text would also hide a misspelled path.
    const optional = [
      'get_system/lcd',
      'get_system/containers',
      'get_wireless/legacy-wireless',
      'get_wireless/legacy-wireless-registrations',
      'get_wireless/legacy-wireless-security-profiles',
    ];
    expect(failures.filter((f) => !optional.some((o) => f.startsWith(`${o}:`)))).toEqual([]);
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
