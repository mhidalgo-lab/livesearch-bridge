// SPDX-License-Identifier: Apache-2.0
// Every read tool once against a real data space, through the read-only fetch. Assertions are about shape and error
// codes; what a store returns is never printed. The admin tools run only with LB_LIVE_ADMIN_*.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildMcpServer, CORE_TOOLS, ScopeSet } from '../packages/core/src/index.ts';
import { testContext } from '../packages/core/test/harness/index.ts';
import { liveAdmin, liveSettings } from './env.ts';
import { readonlyFetch } from './readonly-fetch.ts';

const settings = liveSettings();
const admin = liveAdmin();
const tools = CORE_TOOLS.filter((t) => t.kind === 'read' && t.group !== 'writes');

describe.skipIf(settings === undefined)('live: every read tool', () => {
  let client: Client;
  const covered = new Set<string>();
  const items = (s: Record<string, unknown> | undefined) => (s?.['items'] as Record<string, unknown>[]) ?? [];
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    covered.add(name);
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    // Only our own code, never the message: it may quote the service.
    const code = r.isError === true ? (/^LB_[A-Z_]+/.exec(r.content[0]?.text ?? '')?.[0] ?? 'error') : 'ok';
    return { code, structured: r.structuredContent };
  };
  /** On the `search` API kind some tools refuse the scope: that refusal is the right answer there. */
  const catalogOnly = async (name: string, args?: Record<string, unknown>) => {
    if (settings?.scope.api === 'catalog-service') return ok(name, args);
    expect((await call(name, args)).code, name).toMatch(/^(ok|LB_INPUT_INVALID)$/);
    return undefined;
  };
  const ok = async (name: string, args?: Record<string, unknown>) => {
    const r = await call(name, args);
    expect(r.code, name).toBe('ok');
    return r.structured;
  };

  beforeAll(async () => {
    if (!settings) return;
    const scope = admin === undefined ? settings.scope : { ...settings.scope, admin };
    const fetch = readonlyFetch(undefined, { admin: admin !== undefined });
    const server = buildMcpServer({
      tools,
      contextFor: () => ({ ...testContext({ fetch, scopes: [scope] }), scopes: new ScopeSet([scope]) }),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    client = new Client({ name: 'live', version: '0.0.0' });
    await client.connect(a);
  });

  it('storefront tools answer', async (t) => {
    await ok('whoami');
    const attributes = items(await ok('list_search_attributes'));
    await catalogOnly('list_categories', { limit: 5 });
    const found = await ok('search_products', { phrase: '', limit: 1 });
    await ok('get_facets', { phrase: '' });
    const suggestions = await ok('get_search_suggestions', { phrase: 'sh' });
    await ok('compare_search_scopes', { phrase: '', customer_groups: ['0', '1'], limit: 5 });
    await ok('scan_listing_quality', { phrase: '', pages: 1, limit: 10 });
    await ok('check_search_queries', { queries: [{ phrase: 'shirt' }] });
    await ok('diagnose_facet', { attribute: String(attributes[0]?.['attribute'] ?? 'price') });
    const sku = settings?.knownSku ?? items(found)[0]?.['sku'];
    t.annotate(
      `products: ${typeof found?.['totalCount'] === 'number' && found['totalCount'] > 0 ? 'some' : 'none'}; ` +
        `suggestion fields filled: ${Object.entries(suggestions ?? {})
          .filter(([, v]) => Array.isArray(v) && v.length > 0)
          .map(([k]) => k)
          .join(', ')}`,
    );
    if (typeof sku !== 'string') return;
    await catalogOnly('get_product', { sku });
    await catalogOnly('diagnose_product_visibility', { sku });
    // A simple product may refuse to list variants; any answer of ours will do.
    expect((await call('get_product_variants', { sku })).code).toMatch(/^(ok|LB_)/);
    expect([...covered].sort()).toEqual(
      tools
        .filter((x) => x.group !== 'admin' && !x.name.includes('monitor')) // monitors are read from the team server
        .map((x) => x.name)
        .sort(),
    );
  });

  it.skipIf(admin === undefined)('admin tools answer', async () => {
    await ok('list_synonyms');
    const rules = items(await ok('list_merchandising_rules', { kind: 'all' }));
    await ok('explain_query_rules', { phrase: 'shirt', limit: 10 });
    await ok('get_facet_config');
    await ok('get_search_performance');
    const id = rules.find((r) => typeof r['id'] === 'string')?.['id'] ?? 'no-such-rule';
    expect((await call('get_merchandising_rule', { id })).code).toMatch(/^(ok|LB_NOT_FOUND)$/);
  });
});
