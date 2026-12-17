// SPDX-License-Identifier: Apache-2.0
// What the server knows about an OAuth client after validation (ADR-0019), whichever way it was identified. Every
// value came from the client: names are untrusted text, cleaned here and escaped wherever they are shown.
import { cleanText } from '@livesearch-bridge/core';
import { OAUTH_MAX_CLIENT_NAME, OAUTH_MAX_RAW_CLIENT_NAME, OAUTH_MAX_REDIRECT_URIS } from './constants.ts';
import { isValidRedirectUri } from './redirect.ts';

export type ClientAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
export const CLIENT_AUTH_METHODS: readonly ClientAuthMethod[] = Object.freeze([
  'none',
  'client_secret_basic',
  'client_secret_post',
]);

export type OAuthGrantType = 'authorization_code' | 'refresh_token';
export const OAUTH_GRANT_TYPES: readonly OAuthGrantType[] = Object.freeze([
  'authorization_code',
  'refresh_token',
]);

export interface OAuthClientMetadata {
  /** The CIMD URL or the `lbc_` id. */
  readonly clientId: string;
  readonly kind: 'cimd' | 'dcr';
  /** Cleaned display name, or null when the client gave none. */
  readonly name: string | null;
  readonly redirectUris: readonly string[];
  readonly authMethod: ClientAuthMethod;
  readonly grantTypes: readonly OAuthGrantType[];
}

/** The fields read from a client document; any other field is ignored. */
export interface ClientDocumentFields {
  readonly client_id?: unknown;
  readonly client_name?: unknown;
  readonly redirect_uris?: unknown;
  readonly token_endpoint_auth_method?: unknown;
  readonly grant_types?: unknown;
  readonly response_types?: unknown;
  readonly scope?: unknown;
  readonly client_secret?: unknown;
  readonly client_secret_expires_at?: unknown;
}

/**
 * Characters a client name may not carry: controls, format characters (bidi, zero-width, tags), combining marks,
 * private-use and unassigned code points, line and paragraph separators, variation selectors, and the "blank"
 * letters that render as nothing (Hangul fillers, the braille blank, the Mongolian vowel separator).
 */
// Variation selectors are combining marks (Mn). The Hangul fillers stand alone in the alternation: inside a class they
// would read as one character combining with its neighbour.
const INVISIBLE_RE =
  /[\p{Cc}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\p{Me}\uFFA0\u2800\u180E\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\p{Variation_Selector}\uFEFF\u{E0000}-\u{E0FFF}\u{1D173}-\u{1D17A}]|\u200D|\u034F|\u115F|\u1160|\u3164/gu;
/** More than this many combining marks in a row are dropped (stacked marks can draw over neighbouring text). */
const MARK_RUN_RE = /(\p{M}{3})\p{M}+/gu;
const SPACE_RE = /[\s\p{Zs}]+/gu;

/**
 * A client name made safe to show: NFKC-normalised, invisible and combining characters removed, whitespace collapsed,
 * cut to `OAUTH_MAX_CLIENT_NAME` characters. `null` for an absent name or one with nothing visible left (the page then
 * shows the client's host or "Unnamed app"); `undefined` for a value that is not a string or is absurdly long.
 */
export function cleanClientName(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > OAUTH_MAX_RAW_CLIENT_NAME) return undefined;
  // Whitespace (tabs and line breaks included) becomes a space first, so removing controls cannot glue words.
  const spaced = value.normalize('NFKC').replace(SPACE_RE, ' ');
  const visible = cleanText(spaced)
    .replace(INVISIBLE_RE, '')
    .replace(MARK_RUN_RE, '$1')
    .replace(SPACE_RE, ' ')
    .trim();
  const cut = [...visible].slice(0, OAUTH_MAX_CLIENT_NAME).join('').trim();
  return cut === '' ? null : cut;
}

/** 1 to 10 valid, distinct redirect URIs, else undefined. */
export function checkRedirectUris(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > OAUTH_MAX_REDIRECT_URIS) return undefined;
  const out: string[] = [];
  for (const v of value) {
    if (!isValidRedirectUri(v)) return undefined;
    if (!out.includes(v)) out.push(v);
  }
  return Object.freeze(out);
}

/**
 * The grant types a client may use: absent means both supported ones; a given list must include
 * `authorization_code` and may name only supported types (a metadata document, which is written for many servers,
 * may name others: `ignoreUnknown` drops them). Undefined when the value is not acceptable.
 */
export function checkGrantTypes(
  value: unknown,
  options: { readonly ignoreUnknown?: boolean } = {},
): readonly OAuthGrantType[] | undefined {
  if (value === undefined) return OAUTH_GRANT_TYPES;
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return undefined;
  if (!value.every((v) => typeof v === 'string' && v.length <= 100)) return undefined;
  if (
    options.ignoreUnknown !== true &&
    !value.every((v) => (OAUTH_GRANT_TYPES as readonly unknown[]).includes(v))
  )
    return undefined;
  if (!value.includes('authorization_code')) return undefined;
  return Object.freeze(OAUTH_GRANT_TYPES.filter((g) => value.includes(g)));
}

/** `response_types`: absent, or a list holding only `code`. */
export const checkResponseTypes = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) && value.length > 0 && value.length <= 4 && value.every((v) => v === 'code'));
