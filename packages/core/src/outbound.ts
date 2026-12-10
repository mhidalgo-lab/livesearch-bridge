// SPDX-License-Identifier: Apache-2.0
// The outbound redirect policy (THREAT_MODEL T4). Every request this server makes to another server goes through
// `outboundFetch` or a fetch wrapped by `noRedirects`. A redirect is never followed: it could carry an API key or a
// request body to a host nobody configured. `manual` (not `error`) so the caller sees the 3xx and answers with its
// own clear error. `scripts/test/outbound.test.ts` fails when source code calls the global `fetch` directly.

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** The `redirect` mode an outbound request really gets: `error` when asked for, else `manual`. Never `follow`. */
export function outboundRedirectMode(requested: RequestInit['redirect']): 'manual' | 'error' {
  return requested === 'error' ? 'error' : 'manual';
}

/** `fetch` with the redirect policy applied, whatever the caller put in `init.redirect`. */
export const outboundFetch: FetchLike = (url, init) =>
  globalThis.fetch(url, { ...init, redirect: outboundRedirectMode(init?.redirect) });

/** Wraps any fetch (an injected one included) so a request it is given can never be set to follow redirects. */
export function noRedirects(fetch: FetchLike): FetchLike {
  return (url, init) => fetch(url, { ...init, redirect: outboundRedirectMode(init?.redirect) });
}
