// SPDX-License-Identifier: Apache-2.0
// Redirect URIs of OAuth clients (ADR-0019): https; plain http only to a loopback host (RFC 8252 §7.3); or a
// private-use scheme in reverse-domain form (RFC 8252 §7.1). Compared as exact strings, except that a loopback
// redirect matches whatever its port.
import { OAUTH_MAX_URI_LENGTH } from './constants.ts';

const PRINTABLE_RE = /^[\x21-\x7e]+$/;
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);
/** Schemes a browser or the OS treats specially; never a private-use scheme even when they gain a dot. */
const FORBIDDEN_SCHEMES: ReadonlySet<string> = new Set([
  'javascript',
  'data',
  'file',
  'blob',
  'about',
  'vbscript',
  'filesystem',
  'ftp',
  'ws',
  'wss',
  'chrome',
  'chrome-extension',
  'moz-extension',
  'safari-extension',
  'ms-browser-extension',
  'view-source',
  'resource',
  'intent',
  'mailto',
  'tel',
  'sms',
]);
/** A private-use scheme: reverse-domain form, at least two non-empty labels (RFC 8252 §7.1). */
const PRIVATE_SCHEME_RE = /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+$/;
/** Labels that make a scheme look like the web's own (`http.s`, `https.evil`). */
const WEB_LOOKALIKE = /^(https?|wss?|ftp)$/;

function privateScheme(scheme: string): boolean {
  if (!PRIVATE_SCHEME_RE.test(scheme) || FORBIDDEN_SCHEMES.has(scheme)) return false;
  const labels = scheme.split('.');
  if (labels.some((l) => WEB_LOOKALIKE.test(l) || FORBIDDEN_SCHEMES.has(l))) return false;
  return !WEB_LOOKALIKE.test(labels.join(''));
}

export type RedirectKind = 'https' | 'loopback' | 'private-use';

function parse(value: unknown): { url: URL; kind: RedirectKind } | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > OAUTH_MAX_URI_LENGTH)
    return undefined;
  if (!PRINTABLE_RE.test(value) || value.includes('#') || value.includes('\\')) return undefined;
  const scheme = SCHEME_RE.exec(value)?.[1]?.toLowerCase();
  if (scheme === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return undefined;
  if (scheme === 'https') return url.hostname === '' ? undefined : { url, kind: 'https' };
  if (scheme === 'http') return LOOPBACK_HOSTS.has(url.hostname) ? { url, kind: 'loopback' } : undefined;
  if (!privateScheme(scheme)) return undefined;
  return { url, kind: 'private-use' };
}

/** True for a redirect URI a client may register or present. */
export const isValidRedirectUri = (value: unknown): value is string => parse(value) !== undefined;

/** The kind of a valid redirect URI, else undefined. */
export const redirectKind = (value: unknown): RedirectKind | undefined => parse(value)?.kind;

/** The loopback form without its port, for the RFC 8252 §7.3 comparison. */
const portless = (u: URL): string => `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;

/**
 * Whether the presented `redirect_uri` is one of the registered ones: an exact string match, or, for an `http:`
 * loopback URI, a match of everything but the port.
 */
export function matchRedirectUri(registered: readonly string[], presented: unknown): boolean {
  const p = parse(presented);
  if (p === undefined) return false;
  for (const r of registered) {
    if (r === presented) return true;
    if (p.kind !== 'loopback') continue;
    const q = parse(r);
    if (q !== undefined && q.kind === 'loopback' && portless(q.url) === portless(p.url)) return true;
  }
  return false;
}

/** The host a person sees on the consent page: the host of an https or loopback URI, the scheme of a private one. */
export function redirectDisplayHost(value: string): string {
  const p = parse(value);
  if (p === undefined) return '';
  return p.kind === 'private-use' ? `${p.url.protocol}` : p.url.host;
}

/** True when the URI is a web URI on `origin` (the issuer): a client may not send codes back to this server. */
export function isOnOrigin(value: string, origin: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === new URL(origin).origin;
  } catch {
    return false;
  }
}
