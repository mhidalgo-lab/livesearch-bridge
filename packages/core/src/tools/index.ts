// SPDX-License-Identifier: Apache-2.0
import type { ToolDefinition } from '../tool.ts';
import { explainQueryRules } from './admin/explain-query-rules.ts';
import { getFacetConfig } from './admin/get-facet-config.ts';
import { getSearchPerformance } from './admin/get-search-performance.ts';
import { listSynonyms } from './admin/list-synonyms.ts';
import { getMerchandisingRule, listMerchandisingRules } from './admin/merchandising-rules.ts';
import { getProduct } from './catalog/get-product.ts';
import { getProductVariants } from './catalog/get-product-variants.ts';
import { listCategories } from './catalog/list-categories.ts';
import { listSearchAttributes } from './catalog/list-search-attributes.ts';
import { whoami } from './core/whoami.ts';
import { compareSearchScopes } from './diagnostics/compare-search-scopes.ts';
import { diagnoseFacet } from './diagnostics/diagnose-facet.ts';
import { diagnoseProductVisibility } from './diagnostics/diagnose-product-visibility.ts';
import { scanListingQuality } from './diagnostics/scan-listing-quality.ts';
import { getMonitorHistory } from './monitors/get-monitor-history.ts';
import { listMonitors } from './monitors/list-monitors.ts';
import { checkSearchQueries } from './search/check-search-queries.ts';
import { getFacets } from './search/get-facets.ts';
import { getSearchSuggestions } from './search/get-search-suggestions.ts';
import { searchProducts } from './search/search-products.ts';
import { deleteCategoryRule, setCategoryRule } from './writes/category-rules.ts';
import { listChanges, undoChange } from './writes/changes.ts';
import { createSearchRule, deleteSearchRule, setSearchRuleStatus, updateSearchRule } from './writes/rules.ts';
import { createSynonymGroup, deleteSynonymGroup, updateSynonymGroup } from './writes/synonyms.ts';

/** Every tool this release ships, in catalogue order. */
export const CORE_TOOLS: readonly ToolDefinition[] = Object.freeze([
  whoami,
  searchProducts,
  getFacets,
  listSearchAttributes,
  listCategories,
  getProduct,
  getProductVariants,
  diagnoseProductVisibility,
  compareSearchScopes,
  getSearchSuggestions,
  diagnoseFacet,
  scanListingQuality,
  checkSearchQueries,
  listMonitors,
  getMonitorHistory,
  listSynonyms,
  getSearchPerformance,
  listMerchandisingRules,
  getMerchandisingRule,
  explainQueryRules,
  getFacetConfig,
  createSynonymGroup,
  updateSynonymGroup,
  deleteSynonymGroup,
  createSearchRule,
  updateSearchRule,
  setSearchRuleStatus,
  deleteSearchRule,
  setCategoryRule,
  deleteCategoryRule,
  listChanges,
  undoChange,
] as unknown as ToolDefinition[]);
