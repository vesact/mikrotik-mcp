/**
 * MCP server setup — REST-first with SSH fallback for raw CLI commands.
 * Instantiates the credential provider + transport dependencies, registers tools, returns wired McpServer.
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createCredentialProvider } from './credentials/index.js';
import { fanOut } from './fan-out.js';
import { RestTransportImpl } from './rest/rest-transport.js';
import { SshTransportImpl } from './ssh/ssh-transport.js';
import { createTracer, intentArg, registerFeedbackTool, traceToolCalls } from './telemetry.js';
import { registerChangeTools } from './tools/changes.js';
import { DESTRUCTIVE, READ, targetArg } from './tools/common.js';
import { registerDiagnosticTools } from './tools/diagnostics.js';
import { registerExportTool } from './tools/export.js';
import { registerMonitorTool } from './tools/monitor.js';
import { capText, toolResult } from './tools/output.js';
import { registerReadTools } from './tools/read.js';
import { registerSetupTools, supportsWrite } from './tools/setup.js';
import type { DeviceTransport } from './types/index.js';

/**
 * Version reported to MCP clients, read from package.json so it never drifts
 * from the published release. The Dockerfile copies package.json next to
 * dist/, and in development the path resolves from src/ — both land on the
 * project manifest.
 */
const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

/**
 * Parse a boolean-ish env var. Truthy values: "true", "1", "yes", "on"
 * (case-insensitive). Everything else (including unset) is false.
 */
export function envFlag(value: string | undefined | null): boolean {
  if (!value) return false;
  return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}

export type ServerOptions = {
  /**
   * Narrow this server instance to read-only tools. It can only narrow:
   * `READ_ONLY=true` in the environment wins over `false` here.
   */
  readOnly?: boolean;
};

/** Server instructions, built from what is actually registered. */
function buildInstructions(readOnly: boolean, canSetup: boolean, tracing: boolean): string {
  const lines = [
    'Manages MikroTik RouterOS devices. Call list_devices first for device IDs.',
    "Device tools take `target`: one ID, comma-separated IDs, or 'all'. Results come back per device; one failing device does not fail the others. `limit` caps rows per device (default 100).",
    'Read state with the get_* tools (system, interfaces, ip, firewall, ppp, routing, vpn, wireless, ipv6, queues: pick a `section`) and get_logs; get_menu reads any other menu by path. Lists return {total, truncated, items}: if truncated, raise `limit`. Secrets are redacted.',
  ];
  if (readOnly) {
    lines.push('This server is read-only: no tool here can change a device or send traffic.');
  } else {
    lines.push(
      'Change config with preview_change, then apply_change (a record .id is local to one device). run_diagnostic durations are in seconds (default 5, max 50); ping count defaults to 4.',
      'run_diagnostic, send_wol and generate_traffic make the device send traffic. fetch_file writes a file on the device.',
      'run_command runs a RouterOS CLI command verbatim over SSH on every targeted device: it can change config, cut connectivity or reboot. Use it only for what the other tools cannot do.',
    );
    if (canSetup)
      lines.push('setup_device bootstraps a fresh CHR VM and stores its password in the vault.');
  }
  if (tracing) {
    lines.push(
      'Fill `intent` on each call with why you make it (it is logged to the trace file). If a tool fails, returns something wrong or confusing, or you miss one, call send_feedback.',
    );
  }
  return lines.join('\n');
}

let providerSummaryLogged = false;

/**
 * Create and return a fully-wired MCP server.
 *
 * 1. Instantiates the credential provider (KeePass, env or file) from env vars
 *    and opens it (fail-fast).
 * 2. Instantiates REST transport (primary) and SSH transport (run_command only).
 * 3. Registers the tools; in read-only mode only those annotated `readOnlyHint: true`.
 *
 * Caller is responsible for connecting a transport (stdio / HTTP).
 */
export async function createServer(options: ServerOptions = {}): Promise<McpServer> {
  // fail-fast: throws on bad password, missing vault/file or invalid device list
  const { kind, provider } = await createCredentialProvider(process.env);
  const canSetup = supportsWrite(provider);
  const readOnly = envFlag(process.env.READ_ONLY) || options.readOnly === true;

  if (!providerSummaryLogged) {
    // HTTP transports build a server per session; summarize once, not per session.
    providerSummaryLogged = true;
    const deviceCount = (await provider.listDevices()).length;
    process.stderr.write(
      `[mikrotik-mcp] Credential provider: ${kind} (${deviceCount} device${deviceCount === 1 ? '' : 's'}` +
        `${canSetup ? '' : ', read-only: setup_device withheld'})\n`,
    );
    if (envFlag(process.env.READ_ONLY)) {
      process.stderr.write(
        '[mikrotik-mcp] READ_ONLY mode ENABLED — only tools annotated readOnlyHint are exposed.\n',
      );
    }
  }

  // REST is the primary transport for all structured commands
  const transport: DeviceTransport = new RestTransportImpl();

  // SSH is kept solely for run_command (arbitrary CLI execution not supported by REST API)
  const sshTransport: DeviceTransport = new SshTransportImpl({ acceptAllHostKeys: true });

  const tracer = createTracer(process.env.TRACE_FILE?.trim() || undefined);

  const server = new McpServer(
    { name: 'mikrotik-mcp', version: VERSION },
    { instructions: buildInstructions(readOnly, canSetup, tracer !== undefined) },
  );

  // Every registration below flows through registerTool, so this one wrapper
  // applies two rules:
  // - READ_ONLY: a tool is kept only if it declares readOnlyHint: true; a tool
  //   with no annotations is withheld, so new tools stay out until classified.
  // - Tracing on: every input schema gains the optional `intent` argument.
  type Config = {
    annotations?: { readOnlyHint?: boolean };
    inputSchema?: { extend?: (shape: Record<string, unknown>) => Config['inputSchema'] };
  };
  type LooseRegisterTool = (name: string, config: Config, ...rest: unknown[]) => unknown;
  const original = server.registerTool.bind(server) as unknown as LooseRegisterTool;
  (server as unknown as { registerTool: LooseRegisterTool }).registerTool = (
    name,
    config,
    ...rest
  ) => {
    if (readOnly && config.annotations?.readOnlyHint !== true) return undefined;
    const inputSchema =
      tracer && config.inputSchema?.extend
        ? config.inputSchema.extend({ intent: intentArg })
        : config.inputSchema;
    return original(name, { ...config, inputSchema }, ...rest);
  };

  server.registerTool(
    'list_devices',
    {
      description:
        'List the managed devices (ID, host, notes). Call this first to get the IDs other tools take as target.',
      inputSchema: z.object({}).strict(),
      annotations: READ,
    },
    async () => {
      const devices = await provider.listDevices();
      // password is NEVER exposed (NFR-SEC)
      return toolResult(
        devices.map((d) => ({
          deviceId: d.deviceId,
          hostname: d.hostname,
          username: d.username,
          notes: d.notes || undefined,
        })),
      );
    },
  );

  // run_command has no built-in confirmation step. Approving individual write
  // calls belongs to the MCP client (per-tool approval / allow-lists), which
  // can enforce it; the annotations below let it classify the tool. The
  // server-side control is READ_ONLY=true, which withholds this tool entirely.
  server.registerTool(
    'run_command',
    {
      description:
        'Run a RouterOS CLI command verbatim over SSH on every targeted device. It can change ' +
        'config, cut connectivity or reboot; there is no preview or rollback. Use get_* tools to read.',
      inputSchema: z
        .object({
          target: targetArg,
          command: z.string().min(1).describe('RouterOS CLI command, e.g. "/ip address print"'),
        })
        .strict(),
      annotations: { title: 'Run RouterOS command', ...DESTRUCTIVE },
    },
    async ({ target, command }) => {
      const deps = { provider, transport: sshTransport, sessionId: randomUUID() };
      return toolResult(
        await fanOut(deps, target, async (cred, d) =>
          capText(await d.transport.raw(cred, command)),
        ),
      );
    },
  );

  registerReadTools(server, provider, transport);
  registerChangeTools(server, provider, transport);
  // /export on a large config can take longer than a run_command call.
  const exportTransport: DeviceTransport = new SshTransportImpl({
    acceptAllHostKeys: true,
    timeoutMs: Number.parseInt(process.env.SSH_EXPORT_TIMEOUT_MS ?? '60000', 10),
  });
  registerExportTool(server, provider, exportTransport);
  registerMonitorTool(server, provider, transport);
  registerDiagnosticTools(server, provider, transport);
  registerSetupTools(server, provider, transport);

  if (tracer) {
    registerFeedbackTool(server, tracer);
    traceToolCalls(server, tracer);
  }

  trimToolList(server);
  return server;
}

type ListToolsHandler = (
  request: unknown,
  extra: unknown,
) => Promise<{ tools: Array<{ inputSchema: Record<string, unknown> }> }>;

/**
 * Drop the `$schema` URI the SDK adds to every input schema: clients do not
 * need it and it costs ~50 bytes per tool in a list read before every session.
 * Relies on the SDK's handler map; the tool-surface test fails if it moves.
 */
function trimToolList(server: McpServer): void {
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, ListToolsHandler> })
    ._requestHandlers;
  const original = handlers.get('tools/list');
  if (!original) throw new Error('tools/list handler not found');
  handlers.set('tools/list', async (request, extra) => {
    const result = await original(request, extra);
    for (const tool of result.tools) delete tool.inputSchema.$schema;
    return result;
  });
}
