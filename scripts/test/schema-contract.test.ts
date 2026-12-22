// SPDX-License-Identifier: Apache-2.0
// Every GraphQL document validated against the real schemas (introspection snapshots from `pnpm schema:snapshot`).
// Skipped where a snapshot is absent: snapshots taken from a client sandbox stay local until reviewed.
import { isInputObjectType, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import { definedDocuments, definedMutations } from '../../packages/core/src/index.ts';
import { loadSchema, type SchemaName } from '../schema-fixtures.ts';

/** Which API each document is sent to (see the `scope.api` checks in the tools). */
const USED_WITH: Readonly<Record<string, readonly SchemaName[]>> = {
  LbProductSearch: ['catalog-service'],
  LbProductSearchStorefront: ['search'],
  LbSearchSuggestions: ['catalog-service'],
  LbSearchSuggestionsStorefront: ['search'],
  LbProductsBySku: ['catalog-service'],
  LbProductProbe: ['catalog-service', 'search'],
  LbCheckSearchQuery: ['catalog-service', 'search'],
  LbAttributeMetadata: ['catalog-service', 'search'],
  LbRefineProduct: ['catalog-service'],
  LbVariants: ['catalog-service'],
  LbCategories: ['catalog-service'],
  LbListingScan: ['catalog-service'],
  LbListingScanStorefront: ['search'],
  // Commerce Optimizer has no snapshot yet (ADR-0013, to-verify): its documents select a subset of what Catalog Service
  // documents, so they are checked against that schema as a proxy until a snapshot of the real one exists.
  LbProductSearchOptimizer: ['catalog-service'],
  LbProductProbeOptimizer: ['catalog-service'],
  // Admin documents (`api: 'admin'`, ADR-0020) are validated against the `search-admin` snapshot, when one exists.
  LbAdminProbe: ['search-admin'],
  LbAdminFacetConfigurations: ['search-admin'],
  LbAdminFacetsLegacy: ['search-admin'],
  LbAdminAttributeMetadata: ['search-admin'],
  LbAdminSynonyms: ['search-admin'],
  LbAdminSearchAnalytics: ['search-admin'],
  LbAdminQueryRules: ['search-admin'],
  LbAdminCategoryRules: ['search-admin'],
  LbAdminCategoryRuleDetail: ['search-admin'],
  LbAdminExplainSynonyms: ['search-admin'],
  LbWriteReadSynonyms: ['search-admin'],
  LbWriteReadSearchRules: ['search-admin'],
  LbWriteReadCategoryRule: ['search-admin'],
  LbWriteFindCategory: ['search-admin'],
};

describe('GraphQL documents', () => {
  it('every document says which APIs it is used with', () => {
    expect(
      definedDocuments()
        .map((d) => d.name)
        .sort(),
    ).toEqual(Object.keys(USED_WITH).sort());
  });

  for (const api of ['catalog-service', 'search', 'search-admin'] as const) {
    const schema = loadSchema(api);
    describe.skipIf(schema === undefined)(`against the ${api} schema`, () => {
      for (const doc of definedDocuments().filter((d) => USED_WITH[d.name]?.includes(api))) {
        it(`${doc.name} is valid`, () => {
          if (schema === undefined) return;
          const errors = validate(schema, parse(doc.query)).map((e) => e.message);
          expect(errors).toEqual([]);
        });
      }
    });
  }
});

describe('write documents (ADR-0021)', () => {
  const schema = loadSchema('search-admin');
  if (schema === undefined) throw new Error('the search-admin snapshot is committed');
  for (const doc of definedMutations())
    it(`${doc.name} is valid`, () => {
      expect(validate(schema, parse(doc.query)).map((e) => e.message)).toEqual([]);
    });

  // A write sends whole lists back, so a field the service accepts and the reader does not select would be dropped.
  it.each([
    ['SynonymsInput', 'LbWriteReadSynonyms', []],
    ['QueryRuleInput', 'LbWriteReadSearchRules', []],
    ['EventInput', 'LbWriteReadSearchRules', []],
    ['EventActionInput', 'LbWriteReadSearchRules', []],
    ['QueryConditionGroupInput', 'LbWriteReadSearchRules', []],
    ['QueryConditionInput', 'LbWriteReadSearchRules', []],
    ['TimeframeInput', 'LbWriteReadSearchRules', []],
    // `preview` cannot be read from a category rule; the pipeline always sends false.
    ['CategoryRuleInput', 'LbWriteReadCategoryRule', ['preview']],
  ] as const)('every field of %s is read before a write', (input, document, except) => {
    const query = definedDocuments().find((d) => d.name === document)?.query ?? '';
    const type = schema.getType(input);
    if (!isInputObjectType(type)) throw new Error(`${input} is not an input type`);
    const missing = Object.keys(type.getFields()).filter((f) => !new RegExp(`\\b${f}\\b`).test(query));
    expect(missing).toEqual([...except]);
  });
});
