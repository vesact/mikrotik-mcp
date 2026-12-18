/**
 * Pieces every tool shares: the `target` argument and the annotation presets.
 *
 * Annotations drive READ_ONLY mode: only tools marked `readOnlyHint: true` are
 * registered there, so a tool without annotations is withheld by default.
 */

import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MAX_LIMIT } from './output.js';

/** Device ID, comma-separated IDs, or 'all': explained once in the server instructions. */
export const targetArg = z.string().min(1);

/** Rows per device, default DEFAULT_LIMIT: explained once in the server instructions. */
export const limitArg = z.number().int().min(1).max(MAX_LIMIT).optional();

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
