// SPDX-License-Identifier: Apache-2.0
// Browser sessions (ADR-0017). Web-standard only (ADR-0004). The cookie holds a 32-byte random secret; storage holds
// only its SHA-256 (`sessions.hash`), so a copy of the database cannot be replayed as a session. The role is never in
// the session: the caller reads the user row on every request, so a demotion or a disable takes effect at once.
import type { Clock, Random } from '@livesearch-bridge/core';
import type { SessionRow, Storage, UserRow } from '@livesearch-bridge/storage';
import { sha256, toBase64Url, toHex } from '../encoding.ts';

/** Cookie names on https (`__Host-`: Secure, `Path=/`, no `Domain`, so no sibling subdomain can set or read it). */
export const SESSION_COOKIE = '__Host-lb_session';
export const LOGIN_COOKIE = '__Host-lb_login';
export const FORM_COOKIE = '__Host-lb_form';
/** The same cookies on plain http to a loopback host (browsers refuse `__Host-` without `Secure`). */
export const INSECURE_SESSION_COOKIE = 'lb_session';
export const INSECURE_LOGIN_COOKIE = 'lb_login';
export const INSECURE_FORM_COOKIE = 'lb_form';

export interface CookieNames {
  readonly session: string;
  readonly login: string;
  readonly form: string;
  readonly secure: boolean;
}

/** Cookie names for a public URL: `__Host-` ones on https, plain ones on loopback http. */
export function cookieNames(publicUrl: string): CookieNames {
  const secure = publicUrl.startsWith('https:');
  return secure
    ? { session: SESSION_COOKIE, login: LOGIN_COOKIE, form: FORM_COOKIE, secure }
    : { session: INSECURE_SESSION_COOKIE, login: INSECURE_LOGIN_COOKIE, form: INSECURE_FORM_COOKIE, secure };
}

export const DEFAULT_SESSION_IDLE_MS: number = 30 * 60_000;
export const DEFAULT_SESSION_ABSOLUTE_MS: number = 12 * 3_600_000;
export const MIN_SESSION_IDLE_MS: number = 5 * 60_000;
export const MAX_SESSION_IDLE_MS: number = 24 * 3_600_000;
export const MIN_SESSION_ABSOLUTE_MS: number = 3_600_000;
export const MAX_SESSION_ABSOLUTE_MS: number = 7 * 24 * 3_600_000;
/** Activity is written at most this often per session. */
export const SESSION_TOUCH_INTERVAL_MS = 60_000;
/** An authentication is "recent" for this long: the window of the sensitive actions. */
export const RECENT_AUTH_WINDOW_MS: number = 10 * 60_000;
/** Live sessions a user may hold: the next sign-in ends the oldest. */
export const MAX_SESSIONS_PER_USER = 5;

export interface SessionTimeouts {
  /** Ends a session after this long without a request. */
  readonly idleMs: number;
  /** Ends a session this long after sign-in, whatever the activity. */
  readonly absoluteMs: number;
}

export const DEFAULT_SESSION_TIMEOUTS: SessionTimeouts = Object.freeze({
  idleMs: DEFAULT_SESSION_IDLE_MS,
  absoluteMs: DEFAULT_SESSION_ABSOLUTE_MS,
});

/** Throws `RangeError` for timeouts outside the allowed ranges (or an idle timeout above the absolute one). */
export function checkSessionTimeouts(t: SessionTimeouts): SessionTimeouts {
  const ok = (v: number, min: number, max: number): boolean =>
    Number.isSafeInteger(v) && v >= min && v <= max;
  if (!ok(t.idleMs, MIN_SESSION_IDLE_MS, MAX_SESSION_IDLE_MS)) {
    throw new RangeError('The session idle timeout is between 5 minutes and 24 hours.');
  }
  if (!ok(t.absoluteMs, MIN_SESSION_ABSOLUTE_MS, MAX_SESSION_ABSOLUTE_MS)) {
    throw new RangeError('The session lifetime is between 1 hour and 7 days.');
  }
  if (t.idleMs > t.absoluteMs) throw new RangeError('The idle timeout must not exceed the session lifetime.');
  return Object.freeze({ idleMs: t.idleMs, absoluteMs: t.absoluteMs });
}

const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

/** SHA-256 of a cookie secret, lower-case hex: the stored form. */
export async function hashSecret(secret: string): Promise<string> {
  return toHex(await sha256(secret));
}

/** A fresh 32-byte secret, base64url (43 characters). */
export function newSecret(random: Random): string {
  return toBase64Url(random.bytes(32));
}

export interface NewSession {
  readonly row: SessionRow;
  /** The cookie value. Shown to the browser once, never stored. */
  readonly secret: string;
}

/** A session row for `userId` signed in at `now`. The caller stores it with `Storage.createSession`. */
export async function newSession(
  deps: { readonly random: Random },
  input: {
    readonly userId: string;
    readonly provider: string;
    readonly now: number;
    /** The device token a `token` session is minted from: the session ends with it. */
    readonly tokenId?: string;
    /** When the person really authenticated, if earlier than `now` (an Access assertion's `iat`). Default `now`. */
    readonly authAt?: number;
  },
  timeouts: SessionTimeouts,
  id: string,
): Promise<NewSession> {
  const secret = newSecret(deps.random);
  return {
    secret,
    row: {
      id,
      userId: input.userId,
      hash: await hashSecret(secret),
      csrf: newSecret(deps.random),
      provider: input.provider,
      createdAt: input.now,
      lastSeenAt: input.now,
      authAt: Math.min(input.authAt ?? input.now, input.now),
      expiresAt: input.now + timeouts.absoluteMs,
      revokedAt: null,
      tokenId: input.tokenId ?? null,
    },
  };
}

export type SessionFailure =
  /** Not a session cookie value at all (checked before any storage read). */
  | 'malformed'
  /** No live session: never existed, signed out or revoked. */
  | 'unknown'
  /** Past its absolute lifetime. */
  | 'expired'
  /** No request for longer than the idle timeout. */
  | 'idle'
  | 'user_disabled';

export type SessionCheck =
  | { readonly ok: true; readonly session: SessionRow; readonly user: UserRow }
  | { readonly ok: false; readonly reason: SessionFailure };

/**
 * Loads the session behind a cookie value and decides whether it still lives. Updates last-seen at most once a
 * minute.
 */
export async function loadSession(
  storage: Pick<Storage, 'findSessionByHash' | 'touchSession'>,
  cookieValue: string | undefined,
  clock: Pick<Clock, 'now'>,
  timeouts: SessionTimeouts,
): Promise<SessionCheck> {
  if (cookieValue === undefined || !SECRET_RE.test(cookieValue)) return { ok: false, reason: 'malformed' };
  const now = clock.now();
  const found = await storage.findSessionByHash(await hashSecret(cookieValue), now);
  if (found === undefined) return { ok: false, reason: 'unknown' };
  const { session, user } = found;
  if (now >= session.expiresAt || now < session.createdAt) return { ok: false, reason: 'expired' };
  if (now - session.lastSeenAt >= timeouts.idleMs) return { ok: false, reason: 'idle' };
  if (user.disabledAt !== null) return { ok: false, reason: 'user_disabled' };
  await storage.touchSession(session.id, now, SESSION_TOUCH_INTERVAL_MS);
  return { ok: true, session, user };
}

/** True when the session authenticated for real (sign-in or re-authentication) within the recent window. */
export function isRecentAuth(session: Pick<SessionRow, 'authAt'>, now: number): boolean {
  return now >= session.authAt && now - session.authAt < RECENT_AUTH_WINDOW_MS;
}
