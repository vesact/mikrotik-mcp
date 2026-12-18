/**
 * export_config: the device configuration as RouterOS script, over SSH.
 *
 * REST cannot return /export (RouterOS writes it to the console, the REST
 * call answers []), so this uses the SSH transport, like run_command.
 * RouterOS 7 hides sensitive values in /export by default; show-sensitive is
 * never sent, and the text is redacted again here, line by line, with the
 * same menu-aware rules as reads.
 */

import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fanOut } from '../fan-out.js';
import { isSecretField, menuOf, REDACTED } from '../redaction.js';
import type { CredentialProvider, DeviceTransport } from '../types/index.js';
import { READ, targetArg } from './common.js';
import { capText, toolResult } from './output.js';
import { MENU_PATH, normalizeMenuPath } from './read.js';

/** An export is read whole more often than run_command output: allow more. */
export const MAX_EXPORT = 60_000;

/** A `key=value` token in export text; quoted values may contain spaces and escapes. */
const TOKEN = /(^|\s)([a-z0-9][a-z0-9.-]*)=("(?:[^"\\]|\\.)*"|\S+)/g;

/**
 * Redact secret values in RouterOS export text. Menu headers ("/ppp secret")
 * set the menu for the lines below them, so per-menu rules apply.
 */
export function redactExport(text: string): string {
  let menu: string | undefined;
  // RouterOS wraps long lines with a trailing "\"; join them so no key=value is split.
  return text
    .replace(/\\\r?\n\s+/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const header = /^\/([a-z0-9 .-]+?)\s*$/.exec(line);
      if (header) {
        menu = menuOf(header[1].trim().split(/\s+/).join('/'));
        return line;
      }
      if (line.startsWith('#')) return line;
      return line.replace(TOKEN, (all, sep: string, key: string) =>
        isSecretField(key, menu) ? `${sep}${key}=${REDACTED}` : all,
      );
    })
    .join('\n');
}

/** `/ip/firewall` → `/ip firewall export terse`. */
export function exportCommand(menu?: string, terse?: boolean): string {
  const words = menu ? normalizeMenuPath(menu).slice(1).split('/').join(' ') : '';
  return `${words ? `/${words} ` : '/'}export${terse ? ' terse' : ''}`;
}

export function registerExportTool(
  server: McpServer,
  provider: CredentialProvider,
  sshTransport: DeviceTransport,
): void {
  server.registerTool(
    'export_config',
    {
      description:
        'Export the configuration (or one menu, e.g. /ip/firewall) as RouterOS script, secrets ' +
        'hidden. Over SSH. Use it to review a whole config or prepare changes.',
      inputSchema: z
        .object({
          target: targetArg,
          menu: z.string().regex(MENU_PATH).optional(),
          terse: z.boolean().optional().describe('One line per item'),
        })
        .strict(),
      annotations: READ,
    },
    async ({ target, menu, terse }) => {
      const command = exportCommand(menu, terse);
      const deps = { provider, transport: sshTransport, sessionId: randomUUID() };
      const results = await fanOut(deps, target, async (cred, d) =>
        capText(redactExport(await d.transport.raw(cred, command)), MAX_EXPORT),
      );
      return toolResult(results);
    },
  );
}
