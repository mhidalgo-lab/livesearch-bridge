// SPDX-License-Identifier: Apache-2.0
// Phase 0 spike: answers the open platform questions in docs/RESEARCH.md against a sandbox you may read.
//   LB_LIVE_ENVIRONMENT_ID=… LB_LIVE_API_KEY=… node spikes/livesearch-api/probe.ts [--burst]
// Read-only (queries only, through live/readonly-fetch.ts). It prints status codes, counts, header names and error
// messages, never product data. Copy the answers into RESULTS.md and drop anything that identifies the store.

import { liveSettings } from '../../live/env.ts';
import { readonlyFetch } from '../../live/readonly-fetch.ts';
import {
  type CommerceScope,
  customerGroupHash,
  endpointFor,
  scopeHeaders,
} from '../../packages/core/src/index.ts';

const settings = liveSettings();
if (settings)
  console.log(`Probing the ${settings.scope.environment} endpoints (set LB_LIVE_ENVIRONMENT to change).`);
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
  scope: CommerceScope,
  query: string,
  variables: Record<string, unknown> = {},
  drop: string[] = [],
): Promise<Answer> {
  const headers = await scopeHeaders(scope, 'spike');
  for (const d of drop) delete headers[d];
  const res = await fetchRO(endpointFor(scope.api, scope.environment), {
    method: 'POST',
    headers,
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

const base = settings.scope;

/** Upstream messages with identifiers removed: they may quote the environment id or other UUIDs. */
const scrub = (text: string) =>
  text
    .split(base.environmentId)
    .join('<environment-id>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>');
const errors = (a: Answer) => scrub((a.body.errors ?? []).map((e) => e.message ?? '?').join(' | ') || 'none');
const total = (a: Answer) =>
  (a.body.data?.['productSearch'] as { total_count?: number } | undefined)?.total_count;
const SEARCH =
  'query Spike($size: Int!, $sort: [ProductSearchSortInput!]) { productSearch(phrase: "", page_size: $size, sort: $sort) { total_count items { product { sku } } } }';
const report: string[] = [];
const say = (q: string, a: string) => {
  report.push(`### ${q}\n\n${a}\n`);
  console.log(`\n${q}\n  ${a.replace(/\n/g, '\n  ')}`);
};

const other: CommerceScope = { ...base, api: base.api === 'catalog-service' ? 'search' : 'catalog-service' };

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
const skus = (a: Answer) =>
  (
    (a.body.data?.['productSearch'] as { items?: Array<{ product?: { sku?: string } }> } | undefined)
      ?.items ?? []
  ).map((i) => i.product?.sku ?? '?');
for (const size of [100, 200, 500, 1000]) {
  const a = await post(base, SEARCH, { size });
  const n = (a.body.data?.['productSearch'] as { items?: unknown[] } | undefined)?.items?.length;
  say(`3. page_size ${size}`, `HTTP ${a.status}; items returned: ${n ?? 'n/a'}; errors: ${errors(a)}`);
}
for (const attribute of ['price', 'name', 'relevance', 'position']) {
  const asc = await post(base, SEARCH, { size: 10, sort: [{ attribute, direction: 'ASC' }] });
  const desc = await post(base, SEARCH, { size: 10, sort: [{ attribute, direction: 'DESC' }] });
  const changed = skus(asc).join() !== skus(desc).join();
  say(
    `3. sort by ${attribute}`,
    `HTTP ${asc.status}/${desc.status}; ASC and DESC give a different top 10: ${changed ? 'yes (sort applied)' : 'no (ignored, or all equal)'}; errors: ${errors(desc)}`,
  );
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

// 5. Response headers (names only; values of cache-related ones)
{
  const a = await post(base, SEARCH, { size: 1 });
  const all = [...a.headers.keys()].sort();
  const cache = all.filter((h) =>
    /cache|age|via|cdn|akamai|fastly|x-served|expires|etag|ratelimit|retry/i.test(h),
  );
  say(
    '5. Response headers',
    `all names: ${all.join(', ')}\ncache-related: ${cache.map((n) => `${n}: ${a.headers.get(n)}`).join('; ') || 'none'}`,
  );
}

// 6. products(skus:) with SKUs that productSearch just returned, and categories
{
  const cs: CommerceScope = { ...base, api: 'catalog-service' };
  const sample = skus(await post(cs, SEARCH, { size: 5 })).filter((s) => s !== '?');
  const p = await post(cs, 'query Spike($skus: [String]) { products(skus: $skus) { sku } }', {
    skus: sample,
  });
  const rows = (p.body.data?.['products'] as unknown[] | undefined)?.length;
  if (settings.knownSku) {
    const k = await post(cs, 'query Spike($skus: [String]) { products(skus: $skus) { sku } }', {
      skus: [settings.knownSku],
    });
    const found = ((k.body.data?.['products'] as unknown[] | undefined)?.length ?? 0) > 0;
    say(
      '6. products(skus:) for LB_LIVE_SKU',
      `found: ${found ? 'yes' : 'no (check the SKU, or it is not in this store view)'}`,
    );
  }
  say(
    '6. products(skus:)',
    `HTTP ${p.status}; asked for ${sample.length} SKUs that productSearch returns; rows: ${rows ?? 'n/a'}; errors: ${errors(p)}`,
  );
  const c = await post(cs, 'query Spike { categories { id } }');
  const n = (c.body.data?.['categories'] as unknown[] | undefined)?.length;
  say(
    '6. categories',
    `HTTP ${c.status}; rows: ${n ?? 'n/a'} (customer group ${base.customerGroup}); response ~${Math.round(JSON.stringify(c.body).length / 1024)} KB with ids only; errors: ${errors(c)}`,
  );
}

// 7. Customer group: header vs context, decided on prices (visibility may not differ between groups)
{
  const group = base.customerGroup;
  if (group === '0' || group === 'b6589fc6ab0dc82cf12099d1c2d40ab994e8410c') {
    say(
      '7. Header vs context customer group',
      'skipped: set LB_LIVE_CUSTOMER_GROUP to a group whose prices differ from guests.',
    );
  } else {
    const PRICED =
      'query Spike($size: Int!) { productSearch(phrase: "", page_size: $size) { total_count items { product { sku price_range { minimum_price { final_price { value } } } } } } }';
    const PRICED_CTX =
      'query Spike($size: Int!, $group: String!) { productSearch(phrase: "", page_size: $size, context: { customerGroup: $group }) { total_count items { product { sku price_range { minimum_price { final_price { value } } } } } } }';
    const guest: CommerceScope = { ...base, customerGroup: '0' };
    const groupHash = /^[0-9a-f]{40}$/i.test(group) ? group : await customerGroupHash(group);
    const guestHash = await customerGroupHash('0');
    // A fingerprint of SKU + price for the first 50 items: compared, never printed.
    const print = (a: Answer) =>
      JSON.stringify(
        (
          (a.body.data?.['productSearch'] as { items?: Array<{ product?: unknown }> } | undefined)?.items ??
          []
        ).map((i) => i.product),
      );
    const vars = { size: 50 };
    const guestPlain = print(await post(guest, PRICED, vars));
    const groupPlain = print(await post(base, PRICED, vars));
    const groupHeaderGuestCtx = print(await post(base, PRICED_CTX, { ...vars, group: guestHash }));
    const guestHeaderGroupCtx = print(await post(guest, PRICED_CTX, { ...vars, group: groupHash }));
    let verdict: string;
    if (guestPlain === groupPlain) {
      verdict = `group ${group} sees the same first 50 items and prices as guests through the header alone, so the header has no visible effect for this group: pick a group with its own prices, or the header is ignored.`;
    } else {
      const ctx1 =
        groupHeaderGuestCtx === guestPlain
          ? 'context'
          : groupHeaderGuestCtx === groupPlain
            ? 'header'
            : 'neither';
      const ctx2 =
        guestHeaderGroupCtx === groupPlain
          ? 'context'
          : guestHeaderGroupCtx === guestPlain
            ? 'header'
            : 'neither';
      verdict = `group ${group} differs from guests (header works). Group header + guest context → ${ctx1} wins. Guest header + group context → ${ctx2} wins.`;
    }
    say('7. Header vs context customer group', verdict);
    if (settings.knownSku) {
      // The same four combinations for one SKU the runner knows has a price of its own for this group.
      const ONE =
        'query Spike($sku: String!) { productSearch(phrase: "", page_size: 1, filter: [{ attribute: "sku", eq: $sku }]) { items { product { sku price_range { minimum_price { final_price { value } } } } } } }';
      const ONE_CTX =
        'query Spike($sku: String!, $group: String!) { productSearch(phrase: "", page_size: 1, filter: [{ attribute: "sku", eq: $sku }], context: { customerGroup: $group }) { items { product { sku price_range { minimum_price { final_price { value } } } } } } }';
      const sku = settings.knownSku;
      const g0 = print(await post(guest, ONE, { sku }));
      const g1 = print(await post(base, ONE, { sku }));
      const g1c0 = print(await post(base, ONE_CTX, { sku, group: guestHash }));
      const g0c1 = print(await post(guest, ONE_CTX, { sku, group: groupHash }));
      const pick = (x: string) => (x === g0 ? 'guest' : x === g1 ? 'group' : 'other');
      say(
        '7. Same, for LB_LIVE_SKU',
        g0 === '[]'
          ? 'the SKU is not returned by productSearch for guests'
          : g0 === g1
            ? `the SKU has the same price for guests and group ${group} through the header`
            : `header alone: guest and group differ. Group header + guest context → ${pick(g1c0)} price. Guest header + group context → ${pick(g0c1)} price.`,
      );
    }
  }
}

if (report.join('\n').toLowerCase().includes('merchant registry')) {
  console.log(
    `\nNOTE: "Merchant registry not found" means this environment id is not registered on the ${base.environment} endpoint.` +
      ' Searches cannot be answered until it is fixed. Most often the id is a production data space id used with' +
      ` LB_LIVE_ENVIRONMENT=${base.environment} (or the reverse): try the other value. Answers to 3, 6 and 7 below are not valid.`,
  );
}
console.log('\n--- Markdown for RESULTS.md ---\n');
console.log(report.join('\n'));
