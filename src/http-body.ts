/**
 * Bounded JSON body reader for the HTTP transports.
 *
 * The body is read before any session check, so without bounds one client
 * that can reach the port could exhaust memory with a huge body, or hold a
 * request open forever (#82). MCP JSON-RPC messages are small: 1 MiB is far
 * above any real request.
 */

import type { IncomingMessage } from 'node:http';

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_BODY_TIMEOUT_MS = 30_000;

/** The body exceeds the size limit: answer 413. */
export class BodyTooLargeError extends Error {
  readonly status = 413;
  constructor(limit: number) {
    super(`Request body larger than ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** The body did not arrive in time: answer 408. */
export class BodyTimeoutError extends Error {
  readonly status = 408;
  constructor(ms: number) {
    super(`Request body not received within ${ms} ms`);
    this.name = 'BodyTimeoutError';
  }
}

export type BodyLimits = { maxBytes: number; timeoutMs: number };

/** Limits from MCP_MAX_BODY_BYTES and MCP_BODY_TIMEOUT_MS, else the defaults. */
export function bodyLimitsFromEnv(env: NodeJS.ProcessEnv): BodyLimits {
  const num = (v: string | undefined, fallback: number): number => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    maxBytes: num(env.MCP_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    timeoutMs: num(env.MCP_BODY_TIMEOUT_MS, DEFAULT_BODY_TIMEOUT_MS),
  };
}

/**
 * Read and parse a JSON body within the limits. Resolves undefined for an
 * empty or unparsable body (the MCP transport then reports the error).
 * Rejects with BodyTooLargeError or BodyTimeoutError; chunks past the limit
 * are never kept.
 */
export function readJsonBody(req: IncomingMessage, limits: BodyLimits): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limits.maxBytes) {
      reject(new BodyTooLargeError(limits.maxBytes));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new BodyTimeoutError(limits.timeoutMs))),
      limits.timeoutMs,
    );
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limits.maxBytes) {
        chunks.length = 0;
        finish(() => reject(new BodyTooLargeError(limits.maxBytes)));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () =>
      finish(() => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch {
          resolve(undefined);
        }
      }),
    );
    req.on('error', (err) => finish(() => reject(err)));
  });
}
