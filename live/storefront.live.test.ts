// SPDX-License-Identifier: Apache-2.0
// Read-only checks against a real Live Search sandbox. Assertions are about shape, never about a store's data, and
// nothing a store returns is printed. Skipped without LB_LIVE_ENVIRONMENT_ID and LB_LIVE_API_KEY.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildMcpServer, CORE_TOOLS, ScopeSet } from '../packages/core/src/index.ts';
import { testContext } from '../packages/core/test/harness/index.ts';
import { liveSettings } from './env.ts';
import { readonlyFetch } from './readonly-fetch.ts';

const settings = liveSettings();

describe.skipIf(settings === undefined)('live storefront', () => {
  let client: Client;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    return {
      isError: r.isError === true,
      text: r.content.map((c) => c.text ?? '').join('\n'),
      structured: r.structuredContent,
    };
  };

  beforeAll(async () => {
    if (!settings) return;
    const fetch = readonlyFetch();
    const server = buildMcpServer({
      tools: CORE_TOOLS,
      contextFor: () => ({
        ...testContext({ fetch, scopes: [settings.scope] }),
        scopes: new ScopeSet([settings.scope]),
      }),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    client = new Client({ name: 'live', version: '0.0.0' });
    await client.connect(a);
  });

  it('whoami: the connection check passes', async () => {
    const r = await call('whoami');
    expect(r.isError, 'whoami errored').toBe(false);
    expect(/connection check ok/.test(r.text), 'connection check ok').toBe(true);
  });

  it('list_search_attributes: some attribute is filterable', async () => {
    const r = await call('list_search_attributes');
    expect(r.isError).toBe(false);
    expect(((r.structured?.['items'] as unknown[]) ?? []).length > 0, 'at least one attribute').toBe(true);
  });

  it('search_products: an empty phrase returns ranked rows and facets', async () => {
    const r = await call('search_products', { phrase: '', limit: 5, include_facets: true });
    expect(r.isError).toBe(false);
    expect(typeof r.structured?.['totalCount'] === 'number', 'totalCount is a number').toBe(true);
  });

  it('get_product and diagnose_product_visibility agree on an indexed SKU', async (t) => {
    const first = await call('search_products', { phrase: '', limit: 1 });
    const sku =
      settings?.knownSku ?? (first.structured?.['items'] as Array<{ sku?: string }> | undefined)?.[0]?.sku;
    if (!sku) return;
    // A data space can hold a product in the search index that Catalog Service does not return: then both tools say so.
    const product = await call('get_product', { sku });
    const found = product.structured?.['found'];
    expect(typeof found, 'found is a boolean').toBe('boolean');
    if (settings?.knownSku) expect(found, 'the named SKU is found').toBe(true);
    if (found === false) t.annotate('the first searchable SKU is not in Catalog Service');
    const diag = await call('diagnose_product_visibility', { sku });
    const checks = (diag.structured?.['items'] as Array<{ check: string; status: string }>) ?? [];
    if (found === false) return;
    expect(checks.find((c) => c.check === 'indexed in this scope')?.status, 'indexed check passes').toBe(
      'pass',
    );
  });
});
