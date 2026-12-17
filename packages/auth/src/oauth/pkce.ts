// SPDX-License-Identifier: Apache-2.0
// PKCE (RFC 7636), S256 only (ADR-0019; OAuth 2.1 forbids `plain` where S256 is possible).
import { sha256, toBase64Url } from '../encoding.ts';
import { constantTimeEqual } from '../tokens.ts';

/** The unreserved alphabet of RFC 7636 §4.1, 43 to 128 characters. */
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** An S256 challenge is the base64url of 32 bytes: 43 characters. Clients may send any 43-128 PKCE string. */
const CHALLENGE_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export const isCodeVerifier = (value: unknown): value is string =>
  typeof value === 'string' && VERIFIER_RE.test(value);

export const isCodeChallenge = (value: unknown): value is string =>
  typeof value === 'string' && CHALLENGE_RE.test(value);

/** The S256 challenge of a verifier. */
export async function s256Challenge(verifier: string): Promise<string> {
  return toBase64Url(await sha256(verifier));
}

/** True when `verifier` is well formed and its S256 challenge equals `challenge` (constant-time compare). */
export async function verifyPkceS256(verifier: unknown, challenge: string): Promise<boolean> {
  if (!isCodeVerifier(verifier)) return false;
  return constantTimeEqual(await s256Challenge(verifier), challenge);
}
