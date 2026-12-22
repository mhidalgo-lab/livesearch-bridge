// SPDX-License-Identifier: Apache-2.0
// Device tokens (ADR-0015): `lbt_{prefix}_{secret}`. Only the prefix and the SHA-256 of the whole token are stored.
import type { DeviceTokenRow, Storage, TokenScope, UserRow } from '@livesearch-bridge/storage';
import { sha256, toBase64Url, toHex } from './encoding.ts';

export const TOKEN_DEFAULT_EXPIRY_DAYS = 90;
export const TOKEN_MAX_EXPIRY_DAYS = 365;
export const MAX_LIVE_TOKENS_PER_USER = 20;
/** `last used` is written at most this often per token. */
export const TOKEN_TOUCH_INTERVAL_MS = 60_000;
const DAY_MS = 86_400_000;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const TOKEN_RE = /^lbt_([a-z2-7]{8})_([A-Za-z0-9_-]{43})$/;
const MAX_TOKEN_LENGTH = 64;
const MAX_HEADER_LENGTH = 256;

export type RandomBytes = (length: number) => Uint8Array;
const systemRandom: RandomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

export interface GeneratedToken {
  /** Shown once, never stored. */
  readonly token: string;
  readonly prefix: string;
  /** Lower-case hex SHA-256 of `token`. */
  readonly hash: string;
}

export async function generateToken(random: RandomBytes = systemRandom): Promise<GeneratedToken> {
  // 256 is a multiple of 32, so `byte & 31` is uniform.
  const prefix = Array.from(random(8), (b) => BASE32[b & 31]).join('');
  const token = `lbt_${prefix}_${toBase64Url(random(32))}`;
  return { token, prefix, hash: await hashToken(token) };
}

/** The prefix of a well-formed token, otherwise undefined. */
export function parseToken(text: string): string | undefined {
  if (typeof text !== 'string' || text.length > MAX_TOKEN_LENGTH) return undefined;
  return TOKEN_RE.exec(text)?.[1];
}

export async function hashToken(token: string): Promise<string> {
  return toHex(await sha256(token));
}

/** Compares two strings without an early exit on the first difference (length differences are folded in). */
export function constantTimeEqual(a: string, b: string): boolean {
  const n = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Expiry for a new token: validates the requested lifetime (whole days, 1 to 365). */
export function tokenExpiry(now: number, days: number = TOKEN_DEFAULT_EXPIRY_DAYS): number {
  if (!Number.isInteger(days) || days < 1 || days > TOKEN_MAX_EXPIRY_DAYS) {
    throw new RangeError(`A token lives 1 to ${TOKEN_MAX_EXPIRY_DAYS} days.`);
  }
  return now + days * DAY_MS;
}

/** Internal reasons; callers answer every one with the same 401. */
export type AuthFailure =
  | 'missing'
  | 'malformed'
  | 'unknown'
  | 'mismatch'
  | 'expired'
  | 'revoked'
  | 'user-disabled'
  /** The token is for the other surface (`/mcp` or `/admin`), or an admin token whose user is no longer owner or admin. */
  | 'scope';

export type AuthResult =
  | {
      readonly ok: true;
      readonly user: UserRow;
      readonly token: DeviceTokenRow;
      /** False: somebody else than the user or a current owner issued it (ADR-0021). */
      readonly issuerTrusted: boolean;
    }
  | { readonly ok: false; readonly reason: AuthFailure };

const DUMMY_HASH = '0'.repeat(64);

/**
 * Verifies an `Authorization` header value (`Bearer lbt_...`). The digest comparison runs for every well-formed
 * token, known or not, and happens before expiry, revocation and user checks.
 */
export async function authenticate(
  storage: Pick<Storage, 'findTokenByPrefix' | 'touchToken'>,
  header: string | null | undefined,
  now: number,
  options: { readonly touchIntervalMs?: number; readonly requiredScope?: TokenScope } = {},
): Promise<AuthResult> {
  if (header === undefined || header === null || header === '') return { ok: false, reason: 'missing' };
  if (header.length > MAX_HEADER_LENGTH) return { ok: false, reason: 'malformed' };
  const m = /^Bearer ([^\s]+)$/i.exec(header);
  const text = m?.[1];
  const prefix = text === undefined ? undefined : parseToken(text);
  if (text === undefined || prefix === undefined) return { ok: false, reason: 'malformed' };

  const found = await storage.findTokenByPrefix(prefix);
  const digest = await hashToken(text);
  const equal = constantTimeEqual(digest, found?.token.hash ?? DUMMY_HASH);
  if (found === undefined) return { ok: false, reason: 'unknown' };
  if (!equal) return { ok: false, reason: 'mismatch' };
  if (found.token.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (found.token.expiresAt <= now) return { ok: false, reason: 'expired' };
  if (found.user.disabledAt !== null) return { ok: false, reason: 'user-disabled' };
  // The scope is the token's own; an admin token also needs a user who still holds an admin role right now.
  if (options.requiredScope !== undefined && found.token.scope !== options.requiredScope) {
    return { ok: false, reason: 'scope' };
  }
  if (found.token.scope === 'admin' && found.user.role === 'member') return { ok: false, reason: 'scope' };
  await storage.touchToken(found.token.id, now, options.touchIntervalMs ?? TOKEN_TOUCH_INTERVAL_MS);
  // Owner powers are never reached through a token somebody else made (planted before the person was promoted).
  if (!found.issuerTrusted && found.user.role === 'owner') return { ok: false, reason: 'revoked' };
  return { ok: true, user: found.user, token: found.token, issuerTrusted: found.issuerTrusted };
}

export interface FailureThrottleOptions {
  /** Failures allowed per window (default 20). */
  readonly limit?: number;
  /** Window length (default 5 minutes). */
  readonly windowMs?: number;
  /** Most client keys remembered (default 10 000); the least recently seen is dropped. */
  readonly maxKeys?: number;
}

/**
 * Counts failed authentications per client address (fixed window, in memory, bounded).
 *
 * Usage: verify the token first. Only when verification FAILS, call `record(client, now)` and then
 * `isThrottled(client, now)`; a non-zero answer is the `Retry-After` of a 429 instead of a 401. A request with a
 * valid token never consults the throttle, so a flood of bad guesses from a shared address cannot lock a user out.
 * Memory is bounded, so an attacker with many addresses can evict entries; that weakens throttling, not access.
 */
export class FailureThrottle {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #entries = new Map<string, { start: number; count: number }>();

  constructor(options: FailureThrottleOptions = {}) {
    this.#limit = options.limit ?? 20;
    this.#windowMs = options.windowMs ?? 300_000;
    this.#maxKeys = options.maxKeys ?? 10_000;
  }

  record(clientKey: string, now: number): void {
    const entry = this.#entries.get(clientKey);
    this.#entries.delete(clientKey);
    if (entry === undefined || now - entry.start >= this.#windowMs || now < entry.start) {
      this.#entries.set(clientKey, { start: now, count: 1 });
    } else {
      entry.count++;
      this.#entries.set(clientKey, entry);
    }
    while (this.#entries.size > this.#maxKeys) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /** Seconds until the client may try again, or 0 when it is not throttled. */
  isThrottled(clientKey: string, now: number): number {
    const entry = this.#entries.get(clientKey);
    if (entry === undefined || now - entry.start >= this.#windowMs || entry.count < this.#limit) return 0;
    return Math.max(1, Math.ceil((entry.start + this.#windowMs - now) / 1000));
  }

  get size(): number {
    return this.#entries.size;
  }
}
