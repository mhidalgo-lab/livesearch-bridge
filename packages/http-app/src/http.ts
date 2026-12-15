// SPDX-License-Identifier: Apache-2.0
import type { Context } from 'hono';
import type { AppEnv } from './env.ts';

/**
 * A JSON error answer: `{ error: { code, message } }`. Codes are `LB_*` where an existing error code fits
 * (`LB_NOT_FOUND`, `LB_INPUT_INVALID`, `LB_INTERNAL`) and short lower-case names for transport problems. Messages are
 * ours and never echo request data.
 */
export function httpError(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 429 | 500 | 503,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return c.json({ error: { code, message } }, status, headers);
}
