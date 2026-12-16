// SPDX-License-Identifier: Apache-2.0
// Identity errors (ADR-0017, THREAT_MODEL). Codes are stable (logs, audit rows, tests); messages never contain tokens,
// codes, client secrets or identity provider response bodies.

export type IdentityErrorCode =
  /** The provider could not be reached, timed out, or answered something unusable (bad metadata, non-JSON, 5xx). */
  | 'idp_unavailable'
  /** The provider refused (the callback carried `error=...`, or the token endpoint answered an OAuth error). */
  | 'idp_error'
  /** The callback lacks `code` or `state`, or carries values of the wrong shape. */
  | 'invalid_callback'
  /** No login transaction for this `state`: never issued, already used (replay) or expired. */
  | 'unknown_state'
  /** The login cookie is missing or belongs to another browser's transaction (login CSRF). */
  | 'binding_mismatch'
  /** A transaction of provider A came back to the callback of provider B (mix-up). */
  | 'provider_mismatch'
  /** RFC 9207: the callback's `iss` is not the expected issuer, or a required `iss` is missing. */
  | 'issuer_mismatch'
  /** Signature, algorithm, structure or a required claim is wrong. */
  | 'invalid_token'
  | 'token_expired'
  | 'wrong_issuer'
  | 'wrong_audience'
  | 'nonce_mismatch'
  /** The Cloudflare Access assertion header is absent. */
  | 'missing_assertion'
  | 'email_missing'
  | 'email_unverified'
  /** Google hosted-domain restriction: the `hd` claim is missing or another domain. */
  | 'hd_mismatch'
  /** The setup code is malformed, unknown, used or expired. */
  | 'setup_invalid'
  /** Re-authentication: the sign-in is for a different identity than the session being re-authenticated. */
  | 'reauth_mismatch'
  /** Re-authentication: the provider reports the person authenticated too long ago (or cannot say). */
  | 'reauth_stale';

export class IdentityError extends Error {
  override readonly name = 'IdentityError';
  readonly code: IdentityErrorCode;
  constructor(code: IdentityErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function isIdentityError(error: unknown): error is IdentityError {
  return error instanceof IdentityError;
}

/** A configuration variable is missing or invalid (a startup error; names the variable, never its value). */
export class IdentityConfigError extends Error {
  override readonly name = 'IdentityConfigError';
  readonly variable: string;
  constructor(variable: string, message: string) {
    super(message);
    this.variable = variable;
  }
}
