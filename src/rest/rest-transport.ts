/**
 * REST transport layer — sole owner of HTTP connections to RouterOS devices.
 * No other module may use fetch against device IPs (architectural boundary).
 */

import { redactSecrets } from '../redaction.js';
import type { DeviceCredential, DeviceTransport, RosRecord } from '../types/index.js';
import { RestError } from '../types/index.js';

export interface RestTransportOptions {
  /** REST API port (default: ROUTEROS_REST_PORT env or 443). */
  port?: number;
  /** URL scheme (default: ROUTEROS_REST_SCHEME env or 'https'). */
  scheme?: string;
  /** Request timeout in milliseconds (default: ROUTEROS_TIMEOUT_MS or SSH_TIMEOUT_MS env or 10000). */
  timeoutMs?: number;
  /** Largest response body accepted, in bytes (default: ROUTEROS_MAX_RESPONSE_BYTES or 32 MiB). */
  maxResponseBytes?: number;
  /** Custom fetch implementation (injectable for testing). */
  fetchFn?: typeof fetch;
}

/** 2048 → "2 KiB", 33554432 → "32 MiB". */
function formatBytes(n: number): string {
  return n >= 1048576 ? `${Math.round(n / 1048576)} MiB` : `${Math.round(n / 1024)} KiB`;
}

export class RestTransportImpl implements DeviceTransport {
  private readonly port: number;
  private readonly scheme: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly maxResponseBytes: number;

  constructor(options?: RestTransportOptions) {
    this.port = options?.port ?? parseInt(process.env.ROUTEROS_REST_PORT ?? '443', 10);
    this.scheme = options?.scheme ?? process.env.ROUTEROS_REST_SCHEME ?? 'https';
    this.timeoutMs =
      options?.timeoutMs ??
      parseInt(process.env.ROUTEROS_TIMEOUT_MS ?? process.env.SSH_TIMEOUT_MS ?? '10000', 10);
    this.fetchFn = options?.fetchFn ?? fetch;
    this.maxResponseBytes =
      options?.maxResponseBytes ??
      parseInt(process.env.ROUTEROS_MAX_RESPONSE_BYTES ?? String(32 * 1048576), 10);
  }

  async query(credential: DeviceCredential, path: string): Promise<RosRecord[]> {
    const url = this.buildUrl(credential.hostname, path);
    const response = await this.request(credential, url, 'GET');
    const body = await this.readJson(response, credential);
    // RouterOS returns a single object for singleton resources (e.g. /system/identity)
    const records = (Array.isArray(body) ? body : [body]) as RosRecord[];
    // RouterOS returns PPP passwords, RADIUS secrets and similar fields in
    // clear text to a full-permission account: none of them may reach the model.
    return records.map((r) => redactSecrets(r, path));
  }

  async print(
    credential: DeviceCredential,
    path: string,
    where: Record<string, string>,
  ): Promise<RosRecord[]> {
    const url = this.buildUrl(credential.hostname, `${path.replace(/\/+$/, '')}/print`);
    const query = Object.entries(where).map(([k, v]) => `${k}=${v}`);
    const response = await this.request(credential, url, 'POST', { '.query': query });
    const body = await this.readJson(response, credential);
    const records = (Array.isArray(body) ? body : [body]) as RosRecord[];
    return records.map((r) => redactSecrets(r, path));
  }

  /**
   * Parse a JSON body, refusing more than maxResponseBytes: a full BGP table can
   * be hundreds of MB, and the tools cap rows only after parsing.
   */
  private async readJson(response: Response, credential: DeviceCredential): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) return response.json();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > this.maxResponseBytes) {
        await reader.cancel();
        throw new RestError(
          credential.deviceId,
          0,
          `Response larger than ${formatBytes(this.maxResponseBytes)}; ` +
            'filter it on the device with get_menu where',
        );
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async execute(
    credential: DeviceCredential,
    path: string,
    args?: Record<string, string>,
    options?: { method?: 'PUT' | 'PATCH' | 'DELETE' | 'POST' },
  ): Promise<unknown> {
    const method = options?.method ?? this.inferMethod(path, args);
    const url = this.buildUrl(credential.hostname, path);
    const response = await this.request(credential, url, method, args);
    const text = await response.text();
    if (!text) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    // Writes echo the record they created or changed: redact it like a read.
    const redact = (v: unknown): unknown =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? redactSecrets(v as Record<string, string>, path)
        : v;
    return Array.isArray(parsed) ? parsed.map(redact) : redact(parsed);
  }

  async raw(
    credential: DeviceCredential,
    path: string,
    body?: Record<string, string>,
  ): Promise<string> {
    const url = this.buildUrl(credential.hostname, path);
    const response = await this.request(credential, url, 'POST', body);
    const json = await response.json();
    return JSON.stringify(json);
  }

  private inferMethod(
    path: string,
    args?: Record<string, string>,
  ): 'PUT' | 'PATCH' | 'DELETE' | 'POST' {
    const hasId = /\*[0-9A-Fa-f]+/.test(path);
    if (hasId && (!args || Object.keys(args).length === 0)) return 'DELETE';
    if (hasId) return 'PATCH';
    if (args && Object.keys(args).length > 0) return 'PUT';
    return 'POST';
  }

  private buildUrl(hostname: string, path: string): string {
    // Ensure path starts with /
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${this.scheme}://${hostname}:${this.port}/rest${normalizedPath}`;
  }

  private async request(
    credential: DeviceCredential,
    url: string,
    method: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Basic ${btoa(`${credential.username}:${credential.password}`)}`,
      'Content-Type': 'application/json',
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        body: body && Object.keys(body).length > 0 ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err: unknown) {
      clearTimeout(timeout);
      throw this.handleNetworkError(credential, err);
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      await this.handleHttpError(credential, response);
    }

    return response;
  }

  private handleNetworkError(credential: DeviceCredential, err: unknown): RestError {
    const message = err instanceof Error ? err.message : String(err);
    const sanitized = this.sanitize(message, credential);

    if (message.includes('abort') || message.includes('AbortError')) {
      return new RestError(credential.deviceId, 0, `Request timed out after ${this.timeoutMs}ms`);
    }

    return new RestError(credential.deviceId, 0, sanitized);
  }

  private async handleHttpError(credential: DeviceCredential, response: Response): Promise<never> {
    let detail: string;
    try {
      const body = await response.json();
      detail =
        (body as { detail?: string; message?: string }).detail ??
        (body as { message?: string }).message ??
        response.statusText;
    } catch {
      detail = response.statusText;
    }

    throw new RestError(credential.deviceId, response.status, this.sanitize(detail, credential));
  }

  /** Strip credential values from error messages (NFR-SEC-1). */
  private sanitize(message: string, credential: DeviceCredential): string {
    let sanitized = message;
    if (credential.password) {
      sanitized = sanitized.replaceAll(credential.password, '[REDACTED]');
    }
    if (credential.username) {
      sanitized = sanitized.replaceAll(credential.username, '[REDACTED]');
    }
    return sanitized;
  }
}
