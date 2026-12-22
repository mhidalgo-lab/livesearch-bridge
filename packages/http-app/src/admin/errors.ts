// SPDX-License-Identifier: Apache-2.0
// Errors of the admin API. Messages are our own text: they never echo a submitted value (hard rule 4, ADR-0008).
import { ErrorCode } from '@livesearch-bridge/core';
import { StorageConflictError, StorageGuardError, StorageNotFoundError } from '@livesearch-bridge/storage';
import type { ZodError } from 'zod';

/** Codes the admin API adds to the core set (they describe the caller's rights and state, not Live Search). */
export const AdminCode = {
  Unauthenticated: 'LB_ADMIN_UNAUTHENTICATED',
  Forbidden: 'LB_ADMIN_FORBIDDEN',
  Conflict: 'LB_ADMIN_CONFLICT',
  /** The action needs an authentication in the last 10 minutes; the panel sends the person through `/auth/reauth`. */
  ReauthRequired: 'LB_ADMIN_REAUTH_REQUIRED',
  /** This server's own limit on checks of a personal scope; wait and try again. */
  RateLimited: 'LB_ADMIN_RATE_LIMITED',
} as const;

export type AdminStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500;

export class AdminError extends Error {
  override readonly name = 'AdminError';
  readonly status: AdminStatus;
  readonly code: string;
  constructor(status: AdminStatus, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const invalid = (message: string): AdminError => new AdminError(400, ErrorCode.InputInvalid, message);
export const notFound = (what: string): AdminError =>
  new AdminError(404, ErrorCode.NotFound, `There is no such ${what}.`);
export const forbidden = (message: string): AdminError => new AdminError(403, AdminCode.Forbidden, message);
export const rateLimited = (message: string): AdminError =>
  new AdminError(429, AdminCode.RateLimited, message);
export const conflict = (message: string): AdminError => new AdminError(409, AdminCode.Conflict, message);

/** A path element is ours (a schema property) or a record key the caller chose: only safe, short text is shown. */
function pathText(path: ReadonlyArray<PropertyKey>): string {
  if (path.length === 0) return 'body';
  return path
    .map((p) => {
      const s = String(p);
      return /^[A-Za-z0-9_-]{1,24}$/.test(s) ? s : '…';
    })
    .join('.');
}

/** A 400 built from zod issues without any submitted value in it. */
export function fromZod(error: ZodError, where: string): AdminError {
  const parts = error.issues.slice(0, 4).map((i) => {
    const what = i.code === 'unrecognized_keys' ? 'unknown field' : i.message;
    return `${pathText(i.path)}: ${what}`;
  });
  const more = error.issues.length > 4 ? ` (and ${error.issues.length - 4} more)` : '';
  return invalid(`Invalid ${where}: ${parts.join('; ')}${more}.`);
}

/** Maps what a handler throws to an `AdminError`; anything unknown becomes an opaque 500. */
export function toAdminError(error: unknown): AdminError {
  if (error instanceof AdminError) return error;
  if (error instanceof StorageConflictError) {
    return conflict(
      'The change conflicts with existing data: a name or email is already used, or the record is still referenced.',
    );
  }
  if (error instanceof StorageNotFoundError) return notFound('record');
  if (error instanceof StorageGuardError) {
    return conflict('The record changed while this request was handled. Reload and try again.');
  }
  return new AdminError(500, ErrorCode.Internal, 'The request failed inside the server.');
}
