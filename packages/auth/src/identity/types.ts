// SPDX-License-Identifier: Apache-2.0
// The identity provider contract (ADR-0017).

/**
 * Who the provider vouches for. Only produced after every check passed: signature, issuer, audience, expiry, nonce
 * (OIDC) and a **verified** email address. `email` is canonical (printable ASCII, lower case).
 */
export interface VerifiedIdentity {
  /** The provider id the identity is stored under (`identities.provider`): `google`, `github`, `cf-access`, `oidc`. */
  readonly provider: string;
  /** Stable subject at the provider (`sub`, or GitHub's numeric user id). Never the email or a GitHub login. */
  readonly subject: string;
  readonly email: string;
  readonly emailVerified: true;
  readonly displayName: string | null;
  /**
   * When the person last authenticated at the provider (epoch ms), when it says so: the ID token's `auth_time`, or
   * the issue time of a Cloudflare Access assertion. Re-authentication checks it; absent for Google and GitHub.
   */
  readonly authenticatedAt?: number;
}

/** What the login route hands a redirect provider to build the authorization request. */
export interface AuthorizationRequest {
  /** Exact, pre-registered redirect URI (`<public URL>/auth/callback/<provider id>`). */
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  /** PKCE S256 challenge of the transaction's verifier. */
  readonly codeChallenge: string;
  /** Re-authentication: ask the provider to prompt for credentials again (OIDC `prompt=login`, `max_age=0`). */
  readonly reauth?: boolean;
}

/** What the callback route hands a redirect provider to finish the sign-in. */
export interface AuthorizationResult {
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly nonce: string;
  /** RFC 9207 `iss` callback parameter, when present. */
  readonly issuer?: string;
}

interface ProviderBase {
  /** URL key (`google`, `github`, `oidc`, `cf-access`): `[a-z0-9-]{1,40}`. Also the stored `provider`. */
  readonly id: string;
  /** Shown on the sign-in page. */
  readonly label: string;
}

/** Optional per-request hooks for `complete`. */
export interface CompleteHooks {
  /** Runs best-effort follow-up work (Workers: `waitUntil`). Without it the work is awaited. */
  readonly background?: (task: Promise<unknown>) => void;
  /** Warnings; fields never carry secrets or tokens. */
  readonly warn?: (message: string, fields: Record<string, unknown>) => void;
}

/** Authorization code flow (Google, GitHub, generic OIDC). */
export interface RedirectIdentityProvider extends ProviderBase {
  readonly kind: 'redirect';
  authorizationUrl(request: AuthorizationRequest): Promise<URL>;
  complete(result: AuthorizationResult, hooks?: CompleteHooks): Promise<VerifiedIdentity>;
}

/** Identity asserted by a header from a trusted proxy (Cloudflare Access). */
export interface HeaderIdentityProvider extends ProviderBase {
  readonly kind: 'header';
  verify(headers: Headers): Promise<VerifiedIdentity>;
}

export type IdentityProvider = RedirectIdentityProvider | HeaderIdentityProvider;

/** Provider ids double as URL path segments. */
export const PROVIDER_ID_RE: RegExp = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/**
 * An email address in the one form this server compares: printable ASCII, one `@`, lower case; null otherwise.
 * Non-ASCII addresses are refused: case folding maps some of them onto ASCII ones (the Kelvin sign U+212A lower-cases
 * to `k`), so an account with such an address could claim another person's user.
 */
export function canonicalEmail(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[\x21-\x3f\x41-\x7e]{1,64}@[\x21-\x3f\x41-\x7e]{1,255}$/.test(value))
    return null;
  return value.toLowerCase();
}
