// SPDX-License-Identifier: Apache-2.0
// Login transactions (ADR-0017). A transaction lives in storage (`login_transactions`), never in isolate memory, so any
// process or isolate can finish a sign-in another one started. It is keyed by SHA-256(state) and holds the provider,
// the PKCE verifier and the nonce **sealed** with the key ring (kind `login`), the post-login path, the setup-code hash
// (if any), the user being re-authenticated (if any) and SHA-256 of a random **binding** value that only the browser
// that started the sign-in has (an HttpOnly cookie). The callback must present that cookie, so an attacker cannot make
// a victim's browser finish a sign-in the attacker started (login CSRF). A transaction is consumed once.
import type { Random } from '@livesearch-bridge/core';
import type { LoginTransactionRow, Storage } from '@livesearch-bridge/storage';
import { sha256, toBase64Url, toHex } from '../encoding.ts';
import type { KeyRing } from '../keyring.ts';
import { open, seal } from '../seal.ts';
import { constantTimeEqual } from '../tokens.ts';
import { IdentityError } from './errors.ts';

/** How long a started sign-in may take at the provider. */
export const LOGIN_TTL_MS = 600_000;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
const KIND = 'login';

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await sha256(text));
}

/** The PKCE S256 challenge of a verifier (RFC 7636). */
export async function pkceChallenge(verifier: string): Promise<string> {
  return toBase64Url(await sha256(verifier));
}

export interface StartedLogin {
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
  /** The binding cookie's value. */
  readonly binding: string;
  readonly row: LoginTransactionRow;
}

export interface StartLoginInput {
  readonly provider: string;
  /** The validated same-origin path to return to. */
  readonly next: string;
  readonly now: number;
  /** The setup code the sign-in carries (only its hash is stored). */
  readonly setupCode?: string;
  readonly reauthUserId?: string;
}

/** Builds a transaction row and the values that go to the browser and the provider. The caller stores the row. */
export async function startLogin(
  deps: { readonly ring: KeyRing; readonly random: Random },
  input: StartLoginInput,
): Promise<StartedLogin> {
  const rand = (n: number): string => toBase64Url(deps.random.bytes(n));
  const state = rand(32);
  const verifier = rand(32);
  const nonce = rand(32);
  const binding = rand(32);
  const stateHash = await sha256Hex(state);
  const row: LoginTransactionRow = {
    stateHash,
    provider: input.provider,
    sealed: await seal(deps.ring, KIND, stateHash, JSON.stringify({ v: verifier, n: nonce })),
    bindingHash: await sha256Hex(binding),
    next: input.next,
    setupHash: input.setupCode === undefined ? null : await sha256Hex(input.setupCode),
    reauthUserId: input.reauthUserId ?? null,
    createdAt: input.now,
    expiresAt: input.now + LOGIN_TTL_MS,
  };
  return { state, nonce, codeChallenge: await pkceChallenge(verifier), binding, row };
}

export interface FinishedLogin {
  readonly transaction: LoginTransactionRow;
  readonly codeVerifier: string;
  readonly nonce: string;
}

/**
 * Consumes the transaction for `state` and checks it against the callback: shape of `state`, the transaction exists and
 * is unused and unexpired (`unknown_state`), the binding cookie is the starter's (`binding_mismatch`), the callback is
 * for the provider that started it (`provider_mismatch`). The transaction is consumed before the other checks, so a
 * wrong cookie or provider burns it.
 */
export async function finishLogin(
  deps: { readonly storage: Pick<Storage, 'consumeLoginTransaction'>; readonly ring: KeyRing },
  input: {
    readonly state: string | undefined;
    readonly binding: string | undefined;
    readonly provider: string;
    readonly now: number;
  },
): Promise<FinishedLogin> {
  if (input.state === undefined || !STATE_RE.test(input.state)) {
    throw new IdentityError('invalid_callback', 'the callback has no valid state');
  }
  const stateHash = await sha256Hex(input.state);
  const tx = await deps.storage.consumeLoginTransaction(stateHash, input.now);
  if (tx === undefined) throw new IdentityError('unknown_state', 'no sign-in is waiting for this state');
  const presented = await sha256Hex(input.binding ?? '');
  if (input.binding === undefined || !constantTimeEqual(presented, tx.bindingHash)) {
    throw new IdentityError('binding_mismatch', 'the sign-in was started in another browser');
  }
  if (tx.provider !== input.provider) {
    throw new IdentityError('provider_mismatch', 'the sign-in belongs to another provider');
  }
  let secrets: { v?: unknown; n?: unknown };
  try {
    secrets = JSON.parse((await open(deps.ring, KIND, stateHash, tx.sealed)).reveal()) as typeof secrets;
  } catch {
    throw new IdentityError('unknown_state', 'the sign-in record cannot be opened');
  }
  if (typeof secrets.v !== 'string' || typeof secrets.n !== 'string') {
    throw new IdentityError('unknown_state', 'the sign-in record is damaged');
  }
  return { transaction: tx, codeVerifier: secrets.v, nonce: secrets.n };
}

/** Longest `next` for a panel path. */
const MAX_PANEL_NEXT = 512;
/** Longest `next` for `/oauth/authorize?…`. */
const MAX_OAUTH_NEXT = 2048;

/**
 * A post-sign-in path that stays on this site: it must start with a single `/`, use no backslash, control or
 * non-ASCII character, stay short (512 characters), and name `/admin` (not the API under it) or `/auth/reauth`; or be
 * the OAuth authorization request `/oauth/authorize?…` of ADR-0019 (2 048 characters, the path exactly that).
 * Anything else is the default `/admin` (an open redirect through `next` is refused, THREAT_MODEL).
 */
export function safeNext(value: string | null | undefined, fallback = '/admin'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_OAUTH_NEXT) return fallback;
  if (!/^\/[\x21-\x7e]*$/.test(value) || value.startsWith('//') || value.includes('\\')) return fallback;
  let path: string;
  try {
    const u = new URL(value, 'http://placeholder.invalid');
    if (u.host !== 'placeholder.invalid') return fallback;
    path = u.pathname;
  } catch {
    return fallback;
  }
  // The authorization request of an OAuth client (ADR-0019) carries its parameters in the query, so it may be longer.
  if (path === '/oauth/authorize')
    return value.startsWith('/oauth/authorize?') || value === path ? value : fallback;
  if (value.length > MAX_PANEL_NEXT) return fallback;
  const inPanel =
    (path === '/admin' || path.startsWith('/admin/')) &&
    path !== '/admin/v1' &&
    !path.startsWith('/admin/v1/');
  return inPanel ? value : fallback;
}
