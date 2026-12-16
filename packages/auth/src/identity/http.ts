// SPDX-License-Identifier: Apache-2.0
// Outbound calls to identity providers (hard rule 7, ADR-0017): the host's fetch (`outboundFetch`: no redirect is
// followed), an allow-list of hosts built from the configuration, a timeout, a size cap and JSON only. Failures become
// `idp_unavailable` without the response body (it may echo codes or secrets back).
import { type FetchLike, noRedirects } from '@livesearch-bridge/core';
import { IdentityError } from './errors.ts';

/** Per provider call. */
export const IDP_TIMEOUT_MS = 10_000;
/** Largest provider response read (discovery documents and key sets are a few KiB). */
export const IDP_MAX_RESPONSE_BYTES: number = 256 * 1024;

export const isLoopbackHostname = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';

/**
 * The fetch every identity request goes through: only `https:` URLs (plain `http:` only to a loopback host, and only
 * when `allowLoopback` is set, for the fake provider of the tests) whose host is in `hosts`, without credentials in
 * the URL, and never following a redirect. Anything else throws before a request is made.
 */
export function allowListedFetch(
  fetch: FetchLike,
  hosts: Iterable<string>,
  options: { readonly allowLoopback?: boolean } = {},
): FetchLike {
  const allowed = new Set([...hosts].map((h) => h.toLowerCase()));
  const guarded = noRedirects(fetch);
  return async (url: string, init: RequestInit): Promise<Response> => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new IdentityError('idp_unavailable', 'identity request refused: not a URL');
    }
    const secure = u.protocol === 'https:';
    const loopback =
      options.allowLoopback === true && u.protocol === 'http:' && isLoopbackHostname(u.hostname);
    if (
      (!secure && !loopback) ||
      u.username !== '' ||
      u.password !== '' ||
      !allowed.has(u.host.toLowerCase())
    ) {
      throw new IdentityError('idp_unavailable', 'identity request refused: host is not allowed');
    }
    return guarded(url, init);
  };
}

export interface IdpResponse {
  readonly status: number;
  readonly body: unknown;
}

/** The body as text, refusing (`idp_unavailable`) more than `max` bytes without reading further. */
export async function readCapped(res: Response, max: number): Promise<string> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new IdentityError('idp_unavailable', 'identity provider response is too large');
  }
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new IdentityError('idp_unavailable', 'identity provider response is too large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * Call a provider endpoint and parse its JSON answer. Any status is returned (callers decide what an error status
 * means); network errors, timeouts, redirects, oversized and non-JSON bodies throw `idp_unavailable`.
 */
export async function idpJson(
  fetch: FetchLike,
  url: string,
  init: RequestInit = {},
  what: string = 'identity provider',
  timeoutMs: number = IDP_TIMEOUT_MS,
): Promise<IdpResponse> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new IdentityError('idp_unavailable', `${what} is unreachable`);
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new IdentityError('idp_unavailable', `${what} answered with a redirect`);
  }
  let text: string;
  try {
    text = await readCapped(res, IDP_MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof IdentityError) throw error;
    throw new IdentityError('idp_unavailable', `${what} response could not be read`);
  }
  let body: unknown;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    throw new IdentityError('idp_unavailable', `${what} did not answer JSON`);
  }
  return { status: res.status, body };
}

export const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** An absolute https URL (or http to a loopback host when `allowLoopbackHttp`), without credentials or fragment. */
export function checkEndpoint(value: unknown, allowLoopbackHttp: boolean): URL | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.username !== '' || u.password !== '' || u.hash !== '') return null;
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && allowLoopbackHttp && isLoopbackHostname(u.hostname)) return u;
  return null;
}
