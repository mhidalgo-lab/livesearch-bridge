// SPDX-License-Identifier: Apache-2.0
// The admin credential (ADR-0020): the Services Connector key pair of a Commerce project. It can write and reaches
// every data space of the project, so it is a separate type from the storefront key, held in `Secret`s and used by
// the admin client only. Web-only code: PEM handling uses atob.
import { ENVIRONMENT_TYPES, type EnvironmentType } from '../livesearch/endpoints.ts';
import type { Secret } from '../secret.ts';

export interface AdminCredential {
  /** `x-api-key` of the admin API (the Services Connector API key). Never the storefront key. */
  readonly apiKey: Secret;
  /** The RSA private key, a PKCS#8 PEM (`BEGIN PRIVATE KEY`). Signs the request JWT; never sent. */
  readonly privateKey: Secret;
  /** Which key pair this is, so which gateway answers: the one the data space was registered with. */
  readonly gateway: EnvironmentType;
  /** A stable id for limiter and token scoping (never the key); default `{scope credentialId}:admin`. */
  readonly id?: string;
  /**
   * Writes are allowed on this scope (ADR-0021). The key pair can always write; the bridge only does when this is
   * true. Default false.
   */
  readonly writes?: boolean;
}

/** Marker lines are built, not written out, so no source file holds something that looks like a committed key. */
const DASHES = '-'.repeat(5);
const marker = (edge: 'BEGIN' | 'END', label: string) => `${DASHES}${edge} ${label}${DASHES}`;

export type PemProblem = 'pkcs1' | 'encrypted' | 'not-pem' | 'malformed';

export type PemResult =
  { readonly ok: true; readonly der: Uint8Array } | { readonly ok: false; readonly problem: PemProblem };

/** Our words for each way a private key can be the wrong shape (never a value). */
export const PEM_PROBLEM_TEXT: Readonly<Record<PemProblem, string>> = Object.freeze({
  pkcs1:
    'the private key is in PKCS#1 format (RSA PRIVATE KEY); convert it with: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem',
  encrypted:
    'the private key is encrypted; remove the passphrase with: openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem',
  'not-pem': 'the private key is not a PEM file with a PKCS#8 PRIVATE KEY block',
  malformed: 'the private key block is not valid base64',
});

/** The DER bytes of a PKCS#8 PEM, or the way it is wrong. Does not check the key itself: WebCrypto import does. */
export function parsePkcs8Pem(pem: string): PemResult {
  if (pem.includes(marker('BEGIN', 'RSA PRIVATE KEY'))) return { ok: false, problem: 'pkcs1' };
  if (pem.includes(marker('BEGIN', 'ENCRYPTED PRIVATE KEY'))) return { ok: false, problem: 'encrypted' };
  const begin = marker('BEGIN', 'PRIVATE KEY');
  const end = marker('END', 'PRIVATE KEY');
  const from = pem.indexOf(begin);
  const to = pem.indexOf(end);
  if (from < 0 || to < from) return { ok: false, problem: 'not-pem' };
  const body = pem.slice(from + begin.length, to).replace(/\s+/g, '');
  if (body === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return { ok: false, problem: 'malformed' };
  try {
    const binary = atob(body);
    const der = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);
    return { ok: true, der };
  } catch {
    return { ok: false, problem: 'malformed' };
  }
}

/** The WebCrypto key type (core's lib has the runtime object but not the DOM type name). */
export type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** Smallest RSA key accepted, bits: what RS256 requires (RFC 7518, section 3.3). WebCrypto itself imports smaller ones. */
export const MIN_ADMIN_KEY_BITS = 2048;

/** Our words for a key below the minimum (never a value). */
export const ADMIN_KEY_TOO_SMALL_TEXT: string = `the private key is an RSA key of fewer than ${MIN_ADMIN_KEY_BITS} bits; create a new Services Connector key pair`;

/** The key is RSA but below `MIN_ADMIN_KEY_BITS`. */
export class AdminKeyTooSmallError extends Error {
  override readonly name = 'AdminKeyTooSmallError';
  constructor() {
    super(ADMIN_KEY_TOO_SMALL_TEXT);
  }
}

/**
 * Imports the key as WebCrypto does for signing; non-extractable. Throws `AdminKeyTooSmallError` for a small RSA key,
 * and the runtime's error when the key is not an RSA PKCS#8 key.
 */
export async function importAdminPrivateKey(der: Uint8Array): Promise<SigningKey> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    der as never,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const { modulusLength } = key.algorithm as { readonly modulusLength?: number };
  // An unknown size is refused too.
  if (modulusLength === undefined || modulusLength < MIN_ADMIN_KEY_BITS) throw new AdminKeyTooSmallError();
  return key;
}

const API_KEY_RE = /^[\x21-\x7e]{8,512}$/;

/** Problems with an admin credential's shape, in our words and never with a value (configuration and `doctor`). */
export function adminProblems(admin: AdminCredential): string[] {
  const problems: string[] = [];
  if (!API_KEY_RE.test(admin.apiKey.reveal()))
    problems.push('admin API key must be 8 to 512 visible ASCII characters, no spaces');
  if (!ENVIRONMENT_TYPES.includes(admin.gateway))
    problems.push(`admin gateway must be one of ${ENVIRONMENT_TYPES.join(', ')}`);
  const pem = parsePkcs8Pem(admin.privateKey.reveal());
  if (!pem.ok) problems.push(PEM_PROBLEM_TEXT[pem.problem]);
  return problems;
}
