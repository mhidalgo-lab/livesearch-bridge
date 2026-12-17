// SPDX-License-Identifier: Apache-2.0
// OAuth secrets (ADR-0019): access tokens `lba_{prefix}_{secret}`, refresh tokens `lbr_{prefix}_{secret}`, codes,
// DCR client ids and secrets. Like device tokens (ADR-0015) only a prefix and the SHA-256 of the whole value are stored.
import { toBase64Url } from '../encoding.ts';
import { hashToken, type RandomBytes } from '../tokens.ts';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const systemRandom: RandomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

export type OAuthTokenKind = 'access' | 'refresh';

const KIND_TAG: Readonly<Record<OAuthTokenKind, string>> = { access: 'lba', refresh: 'lbr' };
const OAUTH_TOKEN_RE = /^(lba|lbr)_([a-z2-7]{8})_([A-Za-z0-9_-]{43})$/;
const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const DCR_CLIENT_ID_RE = /^lbc_[A-Za-z0-9_-]{22}$/;
const CLIENT_SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

export interface GeneratedOAuthToken {
  /** Shown once (the token response), never stored. */
  readonly token: string;
  readonly kind: OAuthTokenKind;
  readonly prefix: string;
  /** Lower-case hex SHA-256 of `token`. */
  readonly hash: string;
}

export async function generateOAuthToken(
  kind: OAuthTokenKind,
  random: RandomBytes = systemRandom,
): Promise<GeneratedOAuthToken> {
  // 256 is a multiple of 32, so `byte & 31` is uniform.
  const prefix = Array.from(random(8), (b) => BASE32[b & 31]).join('');
  const token = `${KIND_TAG[kind]}_${prefix}_${toBase64Url(random(32))}`;
  return { token, kind, prefix, hash: await hashToken(token) };
}

/** Kind and prefix of a well-formed OAuth token, otherwise undefined. */
export function parseOAuthToken(
  text: unknown,
): { readonly kind: OAuthTokenKind; readonly prefix: string } | undefined {
  if (typeof text !== 'string' || text.length > 64) return undefined;
  const m = OAUTH_TOKEN_RE.exec(text);
  if (m === null) return undefined;
  return { kind: m[1] === 'lba' ? 'access' : 'refresh', prefix: m[2] as string };
}

/** True for a value shaped like an access token (`lba_`), used to pick the verifier in the bearer middleware. */
export const isAccessTokenShape = (text: string): boolean => parseOAuthToken(text)?.kind === 'access';

export interface GeneratedSecret {
  readonly value: string;
  readonly hash: string;
}

/** An authorization code: 32 random bytes in base64url; stored only as its SHA-256. */
export async function generateAuthorizationCode(
  random: RandomBytes = systemRandom,
): Promise<GeneratedSecret> {
  const value = toBase64Url(random(32));
  return { value, hash: await hashToken(value) };
}

export const isAuthorizationCodeShape = (text: unknown): text is string =>
  typeof text === 'string' && CODE_RE.test(text);

/** The client id of a dynamically registered client: `lbc_` and 16 random bytes in base64url (public). */
export function generateDcrClientId(random: RandomBytes = systemRandom): string {
  return `lbc_${toBase64Url(random(16))}`;
}

export const isDcrClientId = (text: unknown): text is string =>
  typeof text === 'string' && DCR_CLIENT_ID_RE.test(text);

/** The secret of a confidential DCR client: 32 random bytes in base64url, shown once, stored as SHA-256. */
export async function generateClientSecret(random: RandomBytes = systemRandom): Promise<GeneratedSecret> {
  const value = toBase64Url(random(32));
  return { value, hash: await hashToken(value) };
}

export const isClientSecretShape = (text: unknown): text is string =>
  typeof text === 'string' && CLIENT_SECRET_RE.test(text);

/** SHA-256 (lower-case hex) of a code, token or client secret. */
export const hashOAuthSecret = (value: string): Promise<string> => hashToken(value);
