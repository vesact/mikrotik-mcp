/**
 * Pieces every tool shares: the `target` argument and the annotation presets.
 *
 * Annotations drive READ_ONLY mode: only tools marked `readOnlyHint: true` are
 * registered there, so a tool without annotations is withheld by default.
 */

import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DEFAULT_LIMIT, MAX_LIMIT } from './output.js';

export const targetArg = z
  .string()
  .min(1)
  .describe("Device ID from list_devices, comma-separated IDs, or 'all'");

export const limitArg = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIMIT)
  .optional()
  .describe(`Max rows per device for list sections (default ${DEFAULT_LIMIT})`);

/** Reads device state; changes nothing, sends nothing beyond the managed device. */
export const READ: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Makes the device emit traffic or act on other hosts; changes no configuration. */
export const NETWORK_ACTION: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

/** Can change, overwrite or break device state, with no rollback. */
export const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
