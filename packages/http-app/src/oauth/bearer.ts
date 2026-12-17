// SPDX-License-Identifier: Apache-2.0
// OAuth access tokens on `/mcp/*` (ADR-0019). Looked up like device tokens: by prefix, then a constant-time comparison
// of the digests that runs for unknown prefixes too. Every refusal is the caller's one generic 401.
import { constantTimeEqual, hashOAuthSecret, parseOAuthToken } from '@livesearch-bridge/auth';
import type { OAuthConnectionRow, Storage, UserRow } from '@livesearch-bridge/storage';

/** `last used` of a connection is written at most this often. */
export const CONNECTION_TOUCH_INTERVAL_MS = 60_000;
const MAX_HEADER_LENGTH = 256;
const DUMMY_HASH = '0'.repeat(64);

export type AccessTokenResult =
  | { readonly ok: true; readonly user: UserRow; readonly connection: OAuthConnectionRow }
  | { readonly ok: false; readonly reason: string };

/** True when the header carries something shaped like an OAuth access token (so the device-token path is skipped). */
export function looksLikeAccessToken(header: string | null | undefined): boolean {
  if (typeof header !== 'string' || header.length > MAX_HEADER_LENGTH) return false;
  const m = /^Bearer (lba_[^\s]+)$/i.exec(header);
  return m !== null;
}

/**
 * Verifies `Authorization: Bearer lba_…`: a well-formed access token whose digest matches, not revoked or expired, on a
 * live and unexpired connection of an enabled user. The workspace binding is checked by the route (it knows the URL's
 * workspace). Touches the connection's last-used time at most once a minute.
 */
export async function verifyAccessToken(
  storage: Pick<Storage, 'findOAuthToken' | 'touchOAuthConnection'>,
  header: string | null | undefined,
  now: number,
): Promise<AccessTokenResult> {
  if (typeof header !== 'string' || header.length > MAX_HEADER_LENGTH)
    return { ok: false, reason: 'malformed' };
  const text = /^Bearer ([^\s]+)$/i.exec(header)?.[1];
  const parsed = text === undefined ? undefined : parseOAuthToken(text);
  if (text === undefined || parsed === undefined || parsed.kind !== 'access')
    return { ok: false, reason: 'malformed' };
  const found = await storage.findOAuthToken(parsed.prefix);
  const digest = await hashOAuthSecret(text);
  const equal = constantTimeEqual(digest, found?.token.hash ?? DUMMY_HASH);
  if (found === undefined) return { ok: false, reason: 'unknown' };
  if (!equal) return { ok: false, reason: 'mismatch' };
  const { token, connection, user } = found;
  if (token.kind !== 'access') return { ok: false, reason: 'kind' };
  if (token.revokedAt !== null || connection.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (token.expiresAt <= now || connection.expiresAt <= now) return { ok: false, reason: 'expired' };
  if (user.disabledAt !== null) return { ok: false, reason: 'user-disabled' };
  await storage.touchOAuthConnection(connection.id, now, CONNECTION_TOUCH_INTERVAL_MS);
  return { ok: true, user, connection };
}
