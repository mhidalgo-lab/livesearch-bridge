// SPDX-License-Identifier: Apache-2.0
// Signs the admin request JWT (ADR-0020): RS256, header { alg, typ }, our own claims { iat, exp } only. The gateway
// checks the signature and `exp` and nothing else (spike P0-04). Web-only: WebCrypto, `atob`, `btoa`.
// The imported key is non-extractable and, like a signed token, cached per credential in `SharedServices`. Neither
// is ever logged or returned to a tool.
import type { Clock } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import type { AdminCredential } from './credential.ts';
import {
  AdminKeyTooSmallError,
  importAdminPrivateKey,
  PEM_PROBLEM_TEXT,
  parsePkcs8Pem,
  type SigningKey,
} from './credential.ts';

/** Lifetime of a token, seconds. */
export const ADMIN_TOKEN_TTL_S = 300;
/** A cached token is reused until this long before its `exp`, seconds. */
export const ADMIN_TOKEN_RENEW_MARGIN_S = 60;
/** Most credentials a cache remembers; the oldest is dropped first. */
export const ADMIN_TOKEN_CACHE_MAX = 64;

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const textB64 = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));

/** One RS256 JWT: `iat` now, `exp` five minutes later. */
export async function signAdminJwt(key: SigningKey, nowMs: number): Promise<{ token: string; exp: number }> {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ADMIN_TOKEN_TTL_S;
  const signingInput = `${textB64({ alg: 'RS256', typ: 'JWT' })}.${textB64({ iat, exp })}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput),
  );
  return { token: `${signingInput}.${base64Url(new Uint8Array(signature))}`, exp };
}

interface Entry {
  readonly key: Promise<SigningKey>;
  token?: { readonly value: string; readonly exp: number };
}

/** Imported keys and signed tokens, per credential. Hosts that share one across calls pass it as `adminTokens`. */
export class AdminTokenCache {
  readonly #entries = new Map<string, Entry>();
  readonly #max: number;

  constructor(maxEntries: number = ADMIN_TOKEN_CACHE_MAX) {
    this.#max = maxEntries;
  }

  get size(): number {
    return this.#entries.size;
  }

  /**
   * The raw JWT for this credential: the cached one while it has more than the renew margin left, else a new one.
   * `credentialId` is the admin credential's id; the key fingerprints keep a replaced key from reusing a token.
   */
  async token(credentialId: string, admin: AdminCredential, clock: Clock): Promise<string> {
    const id = `${credentialId}\u0000${await admin.apiKey.fingerprint()}\u0000${await admin.privateKey.fingerprint()}`;
    let entry = this.#entries.get(id);
    if (entry !== undefined) {
      // Least recently used: a hit moves the entry to the end, so a busy credential is never the one evicted.
      this.#entries.delete(id);
      this.#entries.set(id, entry);
    } else {
      const key = this.#import(admin);
      entry = { key };
      this.#entries.set(id, entry);
      // A failed import is not kept: the next call tries again (and fails the same way, loudly).
      key.catch(() => {
        if (this.#entries.get(id) === entry) this.#entries.delete(id);
      });
      while (this.#entries.size > this.#max) {
        const oldest = this.#entries.keys().next().value;
        if (oldest === undefined) break;
        this.#entries.delete(oldest);
      }
    }
    const now = clock.now();
    if (entry.token !== undefined && now / 1000 < entry.token.exp - ADMIN_TOKEN_RENEW_MARGIN_S) {
      return entry.token.value;
    }
    const signed = await signAdminJwt(await entry.key, now);
    entry.token = { value: signed.token, exp: signed.exp };
    return signed.token;
  }

  async #import(admin: AdminCredential): Promise<SigningKey> {
    const pem = parsePkcs8Pem(admin.privateKey.reveal());
    if (!pem.ok) {
      throw new LbError(ErrorCode.ConfigMissing, 'The admin private key cannot be used.', {
        hint: `Fix the admin credential: ${PEM_PROBLEM_TEXT[pem.problem]}.`,
      });
    }
    try {
      return await importAdminPrivateKey(pem.der);
    } catch (err) {
      if (err instanceof AdminKeyTooSmallError) {
        throw new LbError(ErrorCode.ConfigMissing, 'The admin private key cannot be used.', {
          hint: `Fix the admin credential: ${err.message}.`,
        });
      }
      // The runtime's message is not echoed: it is not ours.
      throw new LbError(ErrorCode.ConfigMissing, 'The admin private key is not an RSA PKCS#8 key.', {
        hint: 'Use the private key of the Services Connector key pair as an RSA PKCS#8 PEM (openssl pkcs8 -topk8 -nocrypt).',
      });
    }
  }
}
