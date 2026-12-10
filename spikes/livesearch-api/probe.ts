// SPDX-License-Identifier: Apache-2.0
// Phase 0 spike: answers the open platform questions in docs/RESEARCH.md against a sandbox you may read.
//   LB_LIVE_ENVIRONMENT_ID=… LB_LIVE_API_KEY=… node spikes/livesearch-api/probe.ts [--burst]
// Read-only (queries only, through live/readonly-fetch.ts). It prints status codes, counts, header names and error
// messages, never product data. Copy the answers into RESULTS.md and drop anything that identifies the store.

import { liveSettings } from '../../live/env.ts';
import { readonlyFetch } from '../../live/readonly-fetch.ts';
import { endpointFor, type StoreScope, scopeHeaders } from '../../packages/core/src/index.ts';

const settings = liveSettings();
if (!settings) {
  console.error(
    'Set LB_LIVE_ENVIRONMENT_ID and LB_LIVE_API_KEY (and LB_LIVE_ENVIRONMENT, store codes if not the defaults).',
  );
  process.exit(2);
}
const fetchRO = readonlyFetch();

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: { data?: Record<string, unknown> | null; errors?: Array<{ message?: string }> };
}

async function post(
  scope: StoreScope,
  query: string,
  variables: Record<string, unknown> = {},
  drop: string[] = [],
): Promise<Answer> {
  const headers = await scopeHeaders(scope, 'spike');
  for (const d of drop) delete headers[d];
  const res = await fetchRO(endpointFor(scope.api, scope.environment), {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    redirect: 'manual',
  });
  let body: Answer['body'] = {};
  try {
    body = (await res.json()) as Answer['body'];
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, body };
}

const errors = (a: Answer) => (a.body.errors ?? []).map((e) => e.message ?? '?').join(' | ') || 'none';
const total = (a: Answer) =>
  (a.body.data?.['productSearch'] as { total_count?: number } | undefined)?.total_count;
const SEARCH =
  'query Spike($size: Int!, $sort: [ProductSearchSortInput!]) { productSearch(phrase: "", page_size: $size, sort: $sort) { total_count items { product { sku } } } }';
const report: string[] = [];
const say = (q: string, a: string) => {
  report.push(`### ${q}\n\n${a}\n`);
  console.log(`\n${q}\n  ${a.replace(/\n/g, '\n  ')}`);
};

const base = settings.scope;
const other: StoreScope = { ...base, api: base.api === 'catalog-service' ? 'search' : 'catalog-service' };

// 1. Introspection
for (const s of [base, other]) {
  const a = await post(s, 'query Spike { __schema { queryType { name } types { name } } }');
  const types = (a.body.data?.['__schema'] as { types?: unknown[] } | undefined)?.types?.length;
  say(`1. Introspection on ${s.api}`, `HTTP ${a.status}; types: ${types ?? 'n/a'}; errors: ${errors(a)}`);
}

// 2. Search GraphQL without X-Api-Key
for (const s of [base, other]) {
  const a = await post(s, SEARCH, { size: 1 }, ['X-Api-Key']);
  say(
    `2. ${s.api} without X-Api-Key`,
    `HTTP ${a.status}; total_count: ${total(a) ?? 'n/a'}; errors: ${errors(a)}`,
  );
}

// 3. Page size ceiling and sort
for (const size of [100, 200, 500]) {
  const a = await post(base, SEARCH, { size });
  const n = (a.body.data?.['productSearch'] as { items?: unknown[] } | undefined)?.items?.length;
  say(`3. page_size ${size}`, `HTTP ${a.status}; items returned: ${n ?? 'n/a'}; errors: ${errors(a)}`);
}
for (const attribute of ['price', 'name', 'relevance', 'position']) {
  const a = await post(base, SEARCH, { size: 1, sort: [{ attribute, direction: 'DESC' }] });
  say(`3. sort by ${attribute}`, `HTTP ${a.status}; errors: ${errors(a)}`);
}

// 4. Rate limiting (opt in: sends 30 quick requests)
if (process.argv.includes('--burst')) {
  const statuses = await Promise.all(
    Array.from({ length: 30 }, () => post(base, SEARCH, { size: 1 }).then((a) => a.status)),
  );
  const counts: Record<number, number> = {};
  for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
  say('4. 30 concurrent requests', `status counts: ${JSON.stringify(counts)}`);
} else say('4. Rate limiting', 'skipped (pass --burst)');

// 5. Caching headers
{
  const a = await post(base, SEARCH, { size: 1 });
  const names = [...a.headers.keys()].filter((h) =>
    /cache|age|via|cdn|akamai|fastly|x-served|expires|etag|ratelimit|retry/i.test(h),
  );
  say(
    '5. Cache-related response headers',
    names.map((n) => `${n}: ${a.headers.get(n)}`).join('\n') || 'none',
  );
}

// 6. products(skus:) and categories on Catalog Service
{
  const cs: StoreScope = { ...base, api: 'catalog-service' };
  const p = await post(cs, 'query Spike($skus: [String]) { products(skus: $skus) { sku } }', {
    skus: [settings.knownSku ?? 'NO-SUCH-SKU'],
  });
  say(
    '6. products(skus:)',
    `HTTP ${p.status}; errors: ${errors(p)}; rows: ${(p.body.data?.['products'] as unknown[] | undefined)?.length ?? 'n/a'}`,
  );
  const c = await post(cs, 'query Spike { categories { id } }');
  say(
    '6. categories',
    `HTTP ${c.status}; errors: ${errors(c)}; rows: ${(c.body.data?.['categories'] as unknown[] | undefined)?.length ?? 'n/a'}`,
  );
}

// 7. Customer group: header vs context
{
  const ctxQuery =
    'query Spike($group: String!) { productSearch(phrase: "", page_size: 1, context: { customerGroup: $group }) { total_count } }';
  const guestHash = 'b6589fc6ab0dc82cf12099d1c2d40ab994e8410c';
  const plain = await post(base, SEARCH, { size: 1 });
  const ctx = await post(base, ctxQuery, { group: guestHash });
  say(
    '7. Header vs context customer group',
    `header only: total ${total(plain) ?? 'n/a'}; with context (guest hash): total ${total(ctx) ?? 'n/a'}; errors: ${errors(ctx)}\nRepeat with LB_LIVE_CUSTOMER_GROUP set to a group with different visibility to see which one wins.`,
  );
}

console.log('\n--- Markdown for RESULTS.md ---\n');
console.log(report.join('\n'));
