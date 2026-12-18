import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Hoisted mock fns (available inside vi.mock factories) ---

const { mockOpen, mockListDevices, mockResolveCredentials, mockExecuteCommand, mockFanOut } =
  vi.hoisted(() => ({
    mockOpen: vi.fn(),
    mockListDevices: vi.fn(),
    mockResolveCredentials: vi.fn(),
    mockExecuteCommand: vi.fn(),
    mockFanOut: vi.fn(),
  }));

// --- Module mocks ---

vi.mock('../../src/keepass/keepass-client.js', () => ({
  KeePassClientImpl: class MockKeePassClient {
    open = mockOpen;
    listDevices = mockListDevices;
    resolveCredentials = mockResolveCredentials;
    createEntry = vi.fn();
  },
}));

vi.mock('../../src/ssh/ssh-transport.js', () => ({
  SshTransportImpl: class MockSshTransport {
    executeCommand = mockExecuteCommand;
    query = vi.fn();
    execute = vi.fn();
    raw = vi.fn();
  },
}));

vi.mock('../../src/rest/rest-transport.js', () => ({
  RestTransportImpl: class MockRestTransport {
    query = vi.fn();
    execute = vi.fn();
    raw = vi.fn();
  },
}));

vi.mock('../../src/fan-out.js', () => ({
  fanOut: mockFanOut,
}));

// --- Imports (after mocks) ---

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createServer } from '../../src/server.js';
import type { ToolDeps } from '../../src/types/index.js';

describe('createServer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOpen.mockResolvedValue(undefined);
    mockListDevices.mockResolvedValue([]);
    mockFanOut.mockResolvedValue([]);
  });

  it('returns an McpServer instance when vault opens successfully', async () => {
    const server = await createServer();
    expect(server).toBeInstanceOf(McpServer);
  });

  it('calls provider.open() at startup (fail-fast)', async () => {
    await createServer();
    expect(mockOpen).toHaveBeenCalledOnce();
  });

  it('rejects when vault open fails', async () => {
    mockOpen.mockRejectedValue(new Error('Invalid credentials'));
    await expect(createServer()).rejects.toThrow('Invalid credentials');
  });

  describe('list_devices tool', () => {
    it('is registered on the server', async () => {
      const server = await createServer();
      const tools = (server as unknown as { _registeredTools: Record<string, unknown> })
        ._registeredTools;
      expect(tools).toHaveProperty('list_devices');
    });

    it('returns device IDs and hostnames without passwords', async () => {
      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<unknown> }>;
        }
      )._registeredTools;
      const handler = tools.list_devices.handler;

      mockListDevices.mockResolvedValue([
        { deviceId: 'Router-01', hostname: '10.0.0.1', username: 'admin', password: 'secret123' },
        { deviceId: 'Router-02', hostname: '10.0.0.2', username: 'admin', password: 'secret456' },
      ]);

      const result = (await handler({}, {})) as { content: Array<{ text: string }> };
      const parsed = JSON.parse(result.content[0].text) as Array<Record<string, string>>;

      expect(parsed).toHaveLength(2);
      expect(parsed[0]).toEqual({ deviceId: 'Router-01', hostname: '10.0.0.1', username: 'admin' });
      expect(parsed[1]).toEqual({ deviceId: 'Router-02', hostname: '10.0.0.2', username: 'admin' });
      // Password MUST NOT be present
      expect(parsed[0]).not.toHaveProperty('password');
      expect(parsed[1]).not.toHaveProperty('password');
    });
  });

  describe('credential provider selection', () => {
    const ENV_KEYS = ['CREDENTIAL_PROVIDER', 'DEVICE_HOST', 'DEVICE_PASSWORD', 'DEVICE_ID'];

    afterEach(() => {
      for (const key of ENV_KEYS) delete process.env[key];
    });

    it('serves devices from env vars and withholds setup_device', async () => {
      process.env.CREDENTIAL_PROVIDER = 'env';
      process.env.DEVICE_HOST = '192.0.2.10';
      process.env.DEVICE_PASSWORD = 'env-secret';
      process.env.DEVICE_ID = 'lab-router';

      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<unknown> }>;
        }
      )._registeredTools;

      expect(mockOpen).not.toHaveBeenCalled();
      expect(tools).not.toHaveProperty('setup_device');

      const result = (await tools.list_devices.handler({}, {})) as {
        content: Array<{ text: string }>;
      };
      expect(JSON.parse(result.content[0].text)).toEqual([
        { deviceId: 'lab-router', hostname: '192.0.2.10', username: 'admin' },
      ]);
      expect(result.content[0].text).not.toContain('env-secret');
    });

    it('registers setup_device with the KeePass provider', async () => {
      const server = await createServer();
      const tools = (server as unknown as { _registeredTools: Record<string, unknown> })
        ._registeredTools;
      expect(tools).toHaveProperty('setup_device');
    });
  });

  describe('READ_ONLY mode', () => {
    const READ_ONLY_TOOL_NAMES = [
      'list_devices',
      'get_system',
      'get_interfaces',
      'get_ip',
      'get_firewall',
      'get_ppp',
      'get_logs',
      'get_routing',
      'get_vpn',
      'get_wireless',
      'get_ipv6',
      'get_queues',
      'get_menu',
      'preview_change',
      'export_config',
      'monitor_live',
    ];

    const EXCLUDED_TOOL_NAMES = [
      'run_command',
      'apply_change',
      'setup_device',
      'run_diagnostic',
      'fetch_file',
      'send_wol',
      'generate_traffic',
    ];

    const getTools = (server: unknown): Record<string, unknown> =>
      (server as { _registeredTools: Record<string, unknown> })._registeredTools;

    afterEach(() => {
      delete process.env.READ_ONLY;
    });

    it('registers all tools when READ_ONLY is unset (default behavior)', async () => {
      delete process.env.READ_ONLY;
      const server = await createServer();
      const tools = getTools(server);
      for (const name of [...READ_ONLY_TOOL_NAMES, ...EXCLUDED_TOOL_NAMES]) {
        expect(tools, `expected default mode to register ${name}`).toHaveProperty(name);
      }
    });

    it('registers all tools when READ_ONLY=false', async () => {
      process.env.READ_ONLY = 'false';
      const server = await createServer();
      const tools = getTools(server);
      expect(tools).toHaveProperty('run_command');
      expect(tools).toHaveProperty('run_diagnostic');
    });

    it('exposes exactly the read-only allow-list when READ_ONLY=true', async () => {
      process.env.READ_ONLY = 'true';
      const server = await createServer();
      const registered = Object.keys(getTools(server)).sort();
      expect(registered).toEqual([...READ_ONLY_TOOL_NAMES].sort());
    });

    it('withholds all write/execution and active diagnostic tools when READ_ONLY=true', async () => {
      process.env.READ_ONLY = 'true';
      const server = await createServer();
      const tools = getTools(server);
      for (const name of EXCLUDED_TOOL_NAMES) {
        expect(tools, `expected ${name} to be withheld in read-only mode`).not.toHaveProperty(name);
      }
    });

    it('narrows to read-only through the readOnly option', async () => {
      delete process.env.READ_ONLY;
      const server = await createServer({ readOnly: true });
      const registered = Object.keys(getTools(server)).sort();
      expect(registered).toEqual([...READ_ONLY_TOOL_NAMES].sort());
    });

    it('cannot widen READ_ONLY=true through the readOnly option', async () => {
      process.env.READ_ONLY = 'true';
      const server = await createServer({ readOnly: false });
      expect(getTools(server)).not.toHaveProperty('run_command');
    });

    it.each(['1', 'yes', 'on', 'TRUE', 'True', ' true '])(
      'treats %j as enabling read-only mode',
      async (value) => {
        process.env.READ_ONLY = value;
        const server = await createServer();
        const tools = getTools(server);
        expect(tools).not.toHaveProperty('run_command');
        expect(tools).toHaveProperty('list_devices');
      },
    );

    it.each(['0', 'no', 'off', 'false', ''])(
      'treats %j as NOT enabling read-only mode',
      async (value) => {
        process.env.READ_ONLY = value;
        const server = await createServer();
        const tools = getTools(server);
        expect(tools).toHaveProperty('run_command');
      },
    );
  });

  describe('run_command tool', () => {
    it('is registered on the server', async () => {
      const server = await createServer();
      const tools = (server as unknown as { _registeredTools: Record<string, unknown> })
        ._registeredTools;
      expect(tools).toHaveProperty('run_command');
    });

    it('exposes only target and command — no dry-run / confirmation parameter', async () => {
      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { inputSchema?: { shape: Record<string, unknown> } }>;
        }
      )._registeredTools;

      expect(Object.keys(tools.run_command.inputSchema?.shape ?? {}).sort()).toEqual([
        'command',
        'target',
      ]);
    });

    it('advertises itself as a destructive write tool via annotations', async () => {
      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { annotations?: Record<string, unknown> }>;
        }
      )._registeredTools;

      expect(tools.run_command.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    });

    it('executes on the first call — no confirmation round-trip', async () => {
      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<unknown> }>;
        }
      )._registeredTools;

      mockFanOut.mockResolvedValue([{ deviceId: 'Router-01', success: true, data: '' }]);

      await tools.run_command.handler({ target: 'all', command: '/system/reboot' }, {});

      expect(mockFanOut).toHaveBeenCalledOnce();
      expect(mockResolveCredentials).not.toHaveBeenCalled();
    });

    it('calls fanOut with correct target and command', async () => {
      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<unknown> }>;
        }
      )._registeredTools;
      const handler = tools.run_command.handler;

      mockFanOut.mockResolvedValue([
        { deviceId: 'Router-01', success: true, data: 'identity: MikroTik' },
      ]);

      await handler({ target: 'Router-01', command: '/system/identity/print' }, {});

      expect(mockFanOut).toHaveBeenCalledOnce();
      const [deps, target, callback] = mockFanOut.mock.calls[0];
      expect(target).toBe('Router-01');
      expect(deps).toHaveProperty('sessionId');
      expect(deps).toHaveProperty('provider');
      expect(deps).toHaveProperty('transport');
      expect(typeof callback).toBe('function');
    });

    it('generates unique sessionId per tool invocation', async () => {
      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<unknown> }>;
        }
      )._registeredTools;
      const handler = tools.run_command.handler;

      mockFanOut.mockResolvedValue([]);

      await handler({ target: 'all', command: '/system/identity/print' }, {});
      await handler({ target: 'all', command: '/ip/address/print' }, {});

      expect(mockFanOut).toHaveBeenCalledTimes(2);
      const sessionId1 = (mockFanOut.mock.calls[0][0] as ToolDeps).sessionId;
      const sessionId2 = (mockFanOut.mock.calls[1][0] as ToolDeps).sessionId;
      expect(sessionId1).not.toBe(sessionId2);
      // Verify UUID v4 format
      expect(sessionId1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('returns DeviceResult[] as JSON content', async () => {
      const server = await createServer();
      const tools = (
        server as unknown as {
          _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<unknown> }>;
        }
      )._registeredTools;
      const handler = tools.run_command.handler;

      const mockResults = [
        { deviceId: 'Router-01', success: true, data: 'identity: MikroTik' },
        { deviceId: 'Router-02', success: false, error: 'Connection refused' },
      ];
      mockFanOut.mockResolvedValue(mockResults);

      const result = await handler({ target: 'all', command: '/system/identity/print' }, {});

      expect(result).toEqual({
        content: [{ type: 'text', text: JSON.stringify(mockResults) }],
      });
    });
  });
});
