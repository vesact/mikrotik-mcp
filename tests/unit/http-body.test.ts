import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  BodyTimeoutError,
  BodyTooLargeError,
  bodyLimitsFromEnv,
  DEFAULT_MAX_BODY_BYTES,
  readJsonBody,
} from '../../src/http-body.js';

/** A request stream with optional headers, fed by the test. */
function fakeRequest(headers: Record<string, string> = {}): PassThrough & IncomingMessage {
  return Object.assign(new PassThrough(), { headers }) as unknown as PassThrough & IncomingMessage;
}

const limits = { maxBytes: 64, timeoutMs: 200 };

describe('readJsonBody', () => {
  it('parses a body within the limit', async () => {
    const req = fakeRequest();
    const body = readJsonBody(req, limits);
    req.end('{"jsonrpc":"2.0","id":1}');
    expect(await body).toEqual({ jsonrpc: '2.0', id: 1 });
  });

  it('resolves undefined for a body that is not JSON', async () => {
    const req = fakeRequest();
    const body = readJsonBody(req, limits);
    req.end('not json');
    expect(await body).toBeUndefined();
  });

  it('rejects at once when Content-Length announces too much', async () => {
    const req = fakeRequest({ 'content-length': '1000' });
    await expect(readJsonBody(req, limits)).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it('rejects a streamed body past the limit without waiting for the end', async () => {
    const req = fakeRequest();
    const body = readJsonBody(req, limits);
    req.write('x'.repeat(40));
    req.write('x'.repeat(40));
    await expect(body).rejects.toMatchObject({ status: 413 });
  });

  it('rejects a body that never ends', async () => {
    const req = fakeRequest();
    const body = readJsonBody(req, limits);
    req.write('{"jsonrpc":');
    await expect(body).rejects.toBeInstanceOf(BodyTimeoutError);
  });
});

describe('bodyLimitsFromEnv', () => {
  it('defaults to 1 MiB and 30 s', () => {
    expect(bodyLimitsFromEnv({})).toEqual({ maxBytes: DEFAULT_MAX_BODY_BYTES, timeoutMs: 30_000 });
  });

  it('reads positive integers and ignores the rest', () => {
    expect(bodyLimitsFromEnv({ MCP_MAX_BODY_BYTES: '2048', MCP_BODY_TIMEOUT_MS: 'soon' })).toEqual({
      maxBytes: 2048,
      timeoutMs: 30_000,
    });
  });
});
