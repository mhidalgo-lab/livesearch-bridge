// SPDX-License-Identifier: Apache-2.0
// The calls every benchmark makes, over the synthetic catalog of the fake Live Search: `tools/list` and each default
// tool once, plus the largest `check_search_queries`. Shared so the CPU, stdio, `serve` and Worker figures compare.

export interface Case {
  readonly name: string;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
  /** A JSON-RPC method other than tools/call. */
  readonly method?: string;
}

const phrases = ['tent', 'sleeping bag', 'rain jacket', 'stove', 'mug', 'lamp', 'zzz nothing', 'tent 4p'];
export const CASES: readonly Case[] = [
  { name: 'tools/list', method: 'tools/list' },
  { name: 'whoami', tool: 'whoami', args: {} },
  { name: 'search_products', tool: 'search_products', args: { phrase: 'tent' } },
  { name: 'get_search_suggestions', tool: 'get_search_suggestions', args: { phrase: 'te' } },
  { name: 'get_facets', tool: 'get_facets', args: { phrase: 'tent' } },
  { name: 'list_search_attributes', tool: 'list_search_attributes', args: {} },
  { name: 'list_categories', tool: 'list_categories', args: {} },
  { name: 'get_product', tool: 'get_product', args: { sku: 'TENT-2P' } },
  { name: 'get_product_variants', tool: 'get_product_variants', args: { sku: 'JKT-RAIN' } },
  {
    name: 'compare_search_scopes',
    tool: 'compare_search_scopes',
    args: { phrase: 'tent', customer_groups: ['0', '2'] },
  },
  {
    name: 'check_search_queries (8 phrases)',
    tool: 'check_search_queries',
    args: { queries: phrases.map((phrase) => ({ phrase })) },
  },
  {
    name: 'check_search_queries (20 phrases)',
    tool: 'check_search_queries',
    args: { queries: Array.from({ length: 20 }, (_, i) => ({ phrase: phrases[i % phrases.length] })) },
  },
  { name: 'scan_listing_quality', tool: 'scan_listing_quality', args: { phrase: 'tent' } },
  { name: 'diagnose_facet', tool: 'diagnose_facet', args: { attribute: 'color', phrase: 'tent' } },
  {
    name: 'diagnose_product_visibility',
    tool: 'diagnose_product_visibility',
    args: { sku: 'TENT-2P', phrase: 'tent' },
  },
];

/** The JSON-RPC request of one case. */
export function requestOf(c: Case, id: number): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: c.method ?? 'tools/call',
    ...(c.tool === undefined ? {} : { params: { name: c.tool, arguments: c.args ?? {} } }),
  };
}
