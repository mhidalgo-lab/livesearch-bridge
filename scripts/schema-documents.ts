// SPDX-License-Identifier: Apache-2.0
// Which API each GraphQL document is sent to (see the `scope.api` checks in the tools). The schema contract test
// fails when a document is missing here, and the drift watch checks each document against these schemas.
import type { SchemaName } from './schema-fixtures.ts';

export const USED_WITH: Readonly<Record<string, readonly SchemaName[]>> = {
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
