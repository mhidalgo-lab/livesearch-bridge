// SPDX-License-Identifier: Apache-2.0
// Client ID metadata documents (ADR-0019, draft-ietf-oauth-client-id-metadata-document). The client id is an https
// URL; the server fetches it, only on a host the operator listed (`LB_OAUTH_CLIENT_METADATA_HOSTS`, the fourth
// outbound allow-list of hard rule 7), without following a redirect, with a timeout and a size cap, and caches the
// validated result. Errors are our own codes: no response text is ever kept or shown.
import { type Clock, type FetchLike, noRedirects } from '@livesearch-bridge/core';
import { asRecord, isLoopbackHostname } from '../identity/http.ts';
import { isPublicIpAddress, type ResolveHost } from './address.ts';
import {
  type ClientDocumentFields,
  checkGrantTypes,
  checkRedirectUris,
  checkResponseTypes,
  cleanClientName,
  type OAuthClientMetadata,
} from './client.ts';
import { OAUTH_MAX_URI_LENGTH } from './constants.ts';

/** The operator's host policy: exact hosts (with an optional port), or any public host (`*`). */
export type MetadataHostPolicy = 'any' | readonly string[];

export const CIMD_TIMEOUT_MS = 5_000;
export const CIMD_MAX_BYTES: number = 64 * 1024;
export const CIMD_CACHE_TTL_MS = 300_000;
export const CIMD_CACHE_MAX_ENTRIES = 500;
/** A failed fetch is remembered this long, so a broken client cannot make the server fetch on every request. */
export const CIMD_FAILURE_TTL_MS = 30_000;

export type CimdErrorCode =
  /** Not an acceptable client id URL (scheme, credentials, fragment, path, length). */
  | 'client_id_invalid'
  /** The host is not in the operator's list (or, with `*`, is not a public DNS name), or is this server itself. */
  | 'host_not_allowed'
  /** The name resolves to an address that is not public (loopback, private, link-local...) or to none. */
  | 'address_refused'
  | 'unreachable'
  | 'timeout'
  | 'redirect'
  /** A status other than 200. */
  | 'status'
  | 'too_large'
  | 'not_json'
  /** The document breaks the rules (fields, redirect URIs, name, auth method). */
  | 'invalid_document'
  /** The document's `client_id` is not the URL it was fetched from. */
  | 'client_id_mismatch';

export type CimdResult =
  | { readonly ok: true; readonly client: OAuthClientMetadata }
  | { readonly ok: false; readonly error: CimdErrorCode };

const PRINTABLE_RE = /^[\x21-\x7e]+$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Names that resolve to the local machine or a private network by convention. */
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp'];

/** True for a value that is meant as a CIMD client id (an `https:` URL); DCR ids start with `lbc_`. */
export const looksLikeCimdClientId = (value: unknown): value is string =>
  typeof value === 'string' && /^https?:\/\//i.test(value);

/** A host name a `*` policy may reach: a DNS name with at least two labels, not an IP literal or a private name. */
export function isPublicDnsHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h.startsWith('[') || IPV4_RE.test(h) || isLoopbackHostname(h)) return false;
  if (h.length > 253 || PRIVATE_SUFFIXES.some((s) => h.endsWith(s))) return false;
  const labels = h.split('.');
  if (labels.length < 2) return false;
  // The last label is never all digits (no numeric "TLD": it would be an IP address in another notation).
  if (/^\d+$/.test(labels[labels.length - 1] as string)) return false;
  return labels.every((l) => HOST_LABEL_RE.test(l));
}

export interface ClientIdCheckOptions {
  /** Accept `http:` loopback URLs (tests only, mirroring the loopback identity provider of `LB_TEST_ENDPOINT`). */
  readonly allowLoopback?: boolean;
  /** This server's origin: a client id on it is refused (the server would fetch its own pages). */
  readonly issuer?: string;
}

/**
 * Check a CIMD client id against the URL rules and the host policy. Returns the URL, or the error code.
 * Rules: https (plain http to loopback only in test mode), no credentials, no fragment, a path other than `/`, no dot
 * segment, printable ASCII, at most 512 characters, the host listed (exact, with port) or public under `*`.
 */
export function checkClientIdUrl(
  value: unknown,
  hosts: MetadataHostPolicy,
  options: ClientIdCheckOptions = {},
): URL | CimdErrorCode {
  if (typeof value !== 'string' || value.length > OAUTH_MAX_URI_LENGTH || !PRINTABLE_RE.test(value))
    return 'client_id_invalid';
  if (value.includes('#') || value.includes('\\')) return 'client_id_invalid';
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return 'client_id_invalid';
  }
  // The id is compared as a string with the document, so it must already be in its serialised form.
  if (u.href !== value) return 'client_id_invalid';
  if (u.username !== '' || u.password !== '' || u.hash !== '') return 'client_id_invalid';
  if (u.pathname === '/' || u.pathname === '') return 'client_id_invalid';
  if (/(^|\/)\.\.?(\/|$)/.test(value.slice(u.origin.length))) return 'client_id_invalid';
  const loopback = options.allowLoopback === true && u.protocol === 'http:' && isLoopbackHostname(u.hostname);
  if (u.protocol !== 'https:' && !loopback) return 'client_id_invalid';
  if (options.issuer !== undefined && u.origin === safeOrigin(options.issuer)) return 'host_not_allowed';
  if (hosts === 'any') {
    if (!loopback && !isPublicDnsHost(u.hostname)) return 'host_not_allowed';
  } else if (!hosts.includes(u.host.toLowerCase())) {
    return 'host_not_allowed';
  }
  return u;
}

const safeOrigin = (url: string): string | undefined => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

/** Validate a fetched metadata document for `clientId`. */
export function validateClientMetadataDocument(clientId: string, body: unknown): CimdResult {
  const doc = asRecord(body) as ClientDocumentFields | null;
  if (doc === null) return { ok: false, error: 'invalid_document' };
  if (doc.client_id !== clientId) return { ok: false, error: 'client_id_mismatch' };
  // A document is public: a client secret in it is a broken client, never something to keep.
  if ('client_secret' in doc || 'client_secret_expires_at' in doc)
    return { ok: false, error: 'invalid_document' };
  const method = doc.token_endpoint_auth_method;
  if (method !== undefined && method !== 'none') return { ok: false, error: 'invalid_document' };
  const redirectUris = checkRedirectUris(doc.redirect_uris);
  if (redirectUris === undefined) return { ok: false, error: 'invalid_document' };
  const name = cleanClientName(doc.client_name);
  if (name === undefined) return { ok: false, error: 'invalid_document' };
  const grantTypes = checkGrantTypes(doc.grant_types, { ignoreUnknown: true });
  if (grantTypes === undefined || !checkResponseTypes(doc.response_types))
    return { ok: false, error: 'invalid_document' };
  return {
    ok: true,
    client: Object.freeze({
      clientId,
      kind: 'cimd',
      name,
      redirectUris,
      authMethod: 'none',
      grantTypes,
    }),
  };
}

export interface ClientMetadataResolverOptions {
  /** The host's outbound fetch (`outboundFetch`); wrapped here so a redirect is never followed. */
  readonly fetch: FetchLike;
  readonly hosts: MetadataHostPolicy;
  readonly clock: Clock;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly cacheTtlMs?: number;
  readonly failureTtlMs?: number;
  readonly maxEntries?: number;
  /** Test mode: `http:` loopback client ids. */
  readonly allowLoopback?: boolean;
  /** The abort signal of one fetch (default `AbortSignal.timeout`); tests pass a controllable one. */
  readonly timeoutSignal?: (ms: number) => AbortSignal;
  /** This server's origin: client ids on it are refused. */
  readonly issuer?: string;
  /**
   * The host's resolver (Node: `node:dns`). When given, every address of the name must be public before the fetch
   * (T51). The Worker passes none: it cannot reach a private network.
   */
  readonly resolveHost?: ResolveHost;
}

export interface ClientMetadataResolver {
  /** Resolve a CIMD client id: from the cache, from a fetch already in flight for it, or by fetching it. */
  resolve(clientId: string): Promise<CimdResult>;
  /** The cached result for a client id, without any fetch (undefined when none is fresh). */
  cached(clientId: string): CimdResult | undefined;
  /** Entries currently cached (tests and diagnostics). */
  readonly size: number;
}

class FetchFailure extends Error {
  readonly code: CimdErrorCode;
  constructor(code: CimdErrorCode) {
    super(code);
    this.code = code;
  }
}

async function readCappedBody(res: Response, max: number, signal: AbortSignal): Promise<string> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new FetchFailure('too_large');
  }
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void => {
      // Reject first: cancelling settles the pending read, which must not win the race as an end of stream.
      reject(new FetchFailure('timeout'));
      reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await Promise.race([reader.read(), aborted]);
    if (done) break;
    if (signal.aborted) throw new FetchFailure('timeout');
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new FetchFailure('too_large');
    }
    chunks.push(value);
  }
  if (signal.aborted) throw new FetchFailure('timeout');
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(all);
  } catch {
    throw new FetchFailure('not_json');
  }
}

const isJsonType = (value: string | null): boolean => {
  if (value === null) return false;
  const type = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return type === 'application/json' || (type.startsWith('application/') && type.endsWith('+json'));
};

/** The CIMD fetcher with its bounded cache (per process or isolate) and single flight per URL. */
export function createClientMetadataResolver(options: ClientMetadataResolverOptions): ClientMetadataResolver {
  const fetch = noRedirects(options.fetch);
  const timeoutMs = options.timeoutMs ?? CIMD_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? CIMD_MAX_BYTES;
  const ttl = options.cacheTtlMs ?? CIMD_CACHE_TTL_MS;
  const failureTtl = options.failureTtlMs ?? CIMD_FAILURE_TTL_MS;
  const maxEntries = options.maxEntries ?? CIMD_CACHE_MAX_ENTRIES;
  const timeoutSignal = options.timeoutSignal ?? ((ms: number) => AbortSignal.timeout(ms));
  const cache = new Map<string, { at: number; expires: number; result: CimdResult }>();
  const inFlight = new Map<string, Promise<CimdResult>>();

  const remember = (key: string, result: CimdResult): void => {
    const now = options.clock.now();
    cache.delete(key);
    cache.set(key, { at: now, expires: now + (result.ok ? ttl : failureTtl), result });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const fetchDocument = async (url: URL): Promise<CimdResult> => {
    const signal = timeoutSignal(timeoutMs);
    const loopbackTest =
      options.allowLoopback === true && url.protocol === 'http:' && isLoopbackHostname(url.hostname);
    if (options.resolveHost !== undefined && !loopbackTest) {
      let addresses: readonly string[];
      try {
        // The lookup is bounded by the same timeout as the fetch, so a slow resolver cannot hold a fetch slot.
        addresses = await new Promise<readonly string[]>((resolve, reject) => {
          if (signal.aborted) return reject(new Error('timeout'));
          signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
          options.resolveHost?.(url.hostname).then(resolve, reject);
        });
      } catch {
        return { ok: false, error: 'unreachable' };
      }
      if (addresses.length === 0 || !addresses.every(isPublicIpAddress))
        return { ok: false, error: 'address_refused' };
    }
    let res: Response;
    try {
      res = await fetch(url.href, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal,
      });
    } catch {
      return { ok: false, error: signal.aborted ? 'timeout' : 'unreachable' };
    }
    try {
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, error: 'redirect' };
      }
      // An opaque-redirect response (`redirect: 'manual'` in a browser-like fetch) has status 0.
      if ((res.type as string) === 'opaqueredirect') return { ok: false, error: 'redirect' };
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, error: 'status' };
      }
      if (!isJsonType(res.headers.get('content-type'))) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, error: 'not_json' };
      }
      const text = await readCappedBody(res, maxBytes, signal);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { ok: false, error: 'not_json' };
      }
      return validateClientMetadataDocument(url.href, body);
    } catch (error) {
      if (error instanceof FetchFailure) return { ok: false, error: error.code };
      return { ok: false, error: signal.aborted ? 'timeout' : 'unreachable' };
    }
  };

  return {
    async resolve(clientId: string): Promise<CimdResult> {
      const checked = checkClientIdUrl(clientId, options.hosts, {
        ...(options.allowLoopback === true ? { allowLoopback: true } : {}),
        ...(options.issuer === undefined ? {} : { issuer: options.issuer }),
      });
      // A refused id never reaches the network and is not cached (it costs nothing to refuse again).
      if (typeof checked === 'string') return { ok: false, error: checked };
      const now = options.clock.now();
      const hit = cache.get(clientId);
      if (hit !== undefined) {
        if (now < hit.expires && now >= hit.at) {
          cache.delete(clientId);
          cache.set(clientId, hit);
          return hit.result;
        }
        cache.delete(clientId);
      }
      const pending = inFlight.get(clientId);
      if (pending !== undefined) return pending;
      const run = fetchDocument(checked).then((result) => {
        remember(clientId, result);
        return result;
      });
      const tracked = run.finally(() => inFlight.delete(clientId));
      inFlight.set(clientId, tracked);
      return tracked;
    },
    cached(clientId: string): CimdResult | undefined {
      const hit = cache.get(clientId);
      const now = options.clock.now();
      return hit !== undefined && now < hit.expires && now >= hit.at ? hit.result : undefined;
    },
    get size(): number {
      return cache.size;
    },
  };
}
