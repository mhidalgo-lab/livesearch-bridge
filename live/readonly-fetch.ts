// SPDX-License-Identifier: Apache-2.0
// The only fetch the live suite gets: POST to the fixed Live Search hosts, with a body that is a query (never a
// mutation). Anything else throws before it leaves the machine, so a bug in a tool cannot write to a real data space.
import { allAdminEndpoints, allEndpoints, type FetchLike } from '../packages/core/src/index.ts';

const STOREFRONT = allEndpoints();

export interface ReadonlyFetchOptions {
  /** Also allow the two admin API URLs (ADR-0020): pass true only when an admin credential is configured. */
  readonly admin?: boolean;
}

export function readonlyFetch(inner: FetchLike = fetch, options: ReadonlyFetchOptions = {}): FetchLike {
  const allowed = new Set(options.admin === true ? [...STOREFRONT, ...allAdminEndpoints()] : STOREFRONT);
  return async (input, init) => {
    const url = String(input);
    if (!allowed.has(url)) throw new Error(`live: refused a request to a URL outside the allowlist (${url})`);
    if ((init?.method ?? 'GET').toUpperCase() !== 'POST') throw new Error('live: only POST is allowed');
    const body = typeof init?.body === 'string' ? init.body : '';
    const { query } = JSON.parse(body) as { query?: string };
    if (typeof query !== 'string' || !/^\s*query\s/.test(query))
      throw new Error('live: only GraphQL queries are allowed');
    return inner(input, init);
  };
}
