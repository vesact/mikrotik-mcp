/**
 * Usage telemetry: learn from real agent sessions what is broken in this server.
 *
 * Opt-in with TRACE_FILE=/path/traces.jsonl. When set:
 * - every tool gets an optional `intent` argument: the agent says why it calls;
 * - a `send_feedback` tool lets the agent report a broken, confusing or
 *   missing tool;
 * - every tools/call is appended to TRACE_FILE as one JSON line, including the
 *   calls the SDK rejects before any handler runs (unknown tool, bad argument),
 *   which are the clearest sign the surface misleads agents.
 *
 * `npm run trace:report` turns the file into a ranked list of problems.
 * Nothing leaves the machine: the file is local and there is no exporter.
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { isSecretField, menuOf } from './redaction.js';
import { REDACTED } from './tools/output.js';

/** Why the agent makes the call: explained in the server instructions; the schema says it is logged. */
export const intentArg = z.string().max(300).optional().describe('(logged)');

/** Argument names whose values never reach the trace file. */
const SECRET_ARG = /password|secret|passphrase|key|token/i;

/** One line of the trace file. */
export type TraceLine =
  | {
      type: 'call';
      ts: string;
      session: string;
      tool: string;
      intent?: string;
      args: Record<string, unknown>;
      ok: boolean;
      /** Set when the call failed as a whole (validation, unknown tool, handler error). */
      error?: string;
      /** Per-device outcome when the result is a fan-out. */
      devices?: { ok: number; failed: number; errors: string[] };
      truncated?: boolean;
      ms: number;
      bytes: number;
    }
  | {
      type: 'feedback';
      ts: string;
      session: string;
      kind: string;
      tool?: string;
      message: string;
      intent?: string;
    };

export type Tracer = { session: string; write: (line: TraceLine) => void };

/** A tracer appending to `file`, or undefined when tracing is off. */
export function createTracer(file: string | undefined): Tracer | undefined {
  if (!file) return undefined;
  return {
    session: randomUUID(),
    write: (line) => {
      try {
        appendFileSync(file, `${JSON.stringify(line)}\n`);
      } catch (err) {
        // Telemetry must never break a tool call.
        process.stderr.write(`[mikrotik-mcp] trace write failed: ${String(err)}\n`);
      }
    },
  };
}

/**
 * Arguments as written to the trace: secret-looking names redacted at every
 * level, and nested field maps (apply_change `values`, get_menu `where`)
 * checked with the same menu-aware rules as device output.
 */
export function redactArgs(args: Record<string, unknown>): Record<string, unknown> {
  const menu = typeof args.path === 'string' ? menuOf(args.path) : undefined;
  const walk = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'intent') continue;
      if (SECRET_ARG.test(k) || isSecretField(k, menu)) out[k] = REDACTED;
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = walk(v as Record<string, unknown>);
      } else out[k] = v;
    }
    return out;
  };
  return walk(args);
}

/** Summarise a tool result without storing device data. */
function summarise(
  result: CallToolResult,
): Pick<TraceLine & { type: 'call' }, 'ok' | 'error' | 'devices' | 'truncated' | 'bytes'> {
  const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '';
  if (result.isError) return { ok: false, error: text.slice(0, 300), bytes: text.length };
  let devices: { ok: number; failed: number; errors: string[] } | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      Array.isArray(parsed) &&
      parsed.every((r) => r && typeof r === 'object' && 'deviceId' in r && 'success' in r)
    ) {
      const failed = parsed.filter((r) => !r.success);
      devices = {
        ok: parsed.length - failed.length,
        failed: failed.length,
        errors: failed.slice(0, 3).map((r) => String(r.error).slice(0, 200)),
      };
    }
  } catch {
    // not JSON: nothing to count
  }
  return {
    ok: !devices || devices.failed === 0,
    devices,
    truncated: text.includes('"truncated":true') || undefined,
    bytes: text.length,
  };
}

type RequestHandler = (
  request: { params: { name: string; arguments?: Record<string, unknown> } },
  extra: unknown,
) => Promise<CallToolResult>;

/**
 * Wrap the server's tools/call handler so every call is traced. Call after all
 * tools are registered. Relies on the SDK's handler map; the tool-surface test
 * fails if an SDK upgrade moves it.
 */
export function traceToolCalls(server: McpServer, tracer: Tracer): void {
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, RequestHandler> })
    ._requestHandlers;
  const original = handlers.get('tools/call');
  if (!original) throw new Error('tools/call handler not found: cannot enable tracing');
  handlers.set('tools/call', async (request, extra) => {
    const started = performance.now();
    const raw = request.params.arguments ?? {};
    let result: CallToolResult;
    try {
      result = await original(request, extra);
    } catch (err) {
      tracer.write({
        type: 'call',
        ts: new Date().toISOString(),
        session: tracer.session,
        tool: request.params.name,
        intent: typeof raw.intent === 'string' ? raw.intent : undefined,
        args: redactArgs(raw),
        ok: false,
        error: String(err).slice(0, 300),
        ms: Math.round(performance.now() - started),
        bytes: 0,
      });
      throw err;
    }
    if (request.params.name !== 'send_feedback') {
      tracer.write({
        type: 'call',
        ts: new Date().toISOString(),
        session: tracer.session,
        tool: request.params.name,
        intent: typeof raw.intent === 'string' ? raw.intent : undefined,
        args: redactArgs(raw),
        ...summarise(result),
        ms: Math.round(performance.now() - started),
      });
    }
    return result;
  });
}

export const FEEDBACK_KINDS = [
  'bug',
  'wrong-result',
  'confusing',
  'missing',
  'slow',
  'other',
] as const;

/** Register send_feedback. Read-only as far as devices go: it only appends to the trace file. */
export function registerFeedbackTool(server: McpServer, tracer: Tracer): void {
  server.registerTool(
    'send_feedback',
    {
      description:
        'Report a problem with this server: a tool that failed, returned wrong data, was confusing, ' +
        'or a tool you needed and did not find. Changes nothing on any device.',
      inputSchema: z
        .object({
          kind: z.enum(FEEDBACK_KINDS),
          tool: z.string().optional().describe('Tool concerned, if any'),
          message: z.string().min(1).max(2000).describe('What happened and what you expected'),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      kind,
      tool,
      message,
      intent,
    }: {
      kind: string;
      tool?: string;
      message: string;
      intent?: string;
    }) => {
      tracer.write({
        type: 'feedback',
        ts: new Date().toISOString(),
        session: tracer.session,
        kind,
        tool,
        message,
        intent,
      });
      return { content: [{ type: 'text', text: 'Thanks, recorded.' }] };
    },
  );
}
