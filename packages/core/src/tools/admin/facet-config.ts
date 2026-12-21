// SPDX-License-Identifier: Apache-2.0
// Facet configuration from the Live Search admin API, shared by `get_facet_config` and `diagnose_facet` (P7-06,
// P7-10). Which facet surface the admin UI writes today is not known (spike row 7), so the paged surface
// (`facetConfigurationsCS`) is read first and the legacy one (`facetsConfiguration`) only when it holds nothing.
// Every title, code and label here is upstream text: callers put it in data blocks only.
import type { ToolContext } from '../../context.ts';
import { queryAdmin } from '../../graphql/admin-client.ts';
import { defineDocument } from '../../graphql/document.ts';
import type { StoreScope } from '../../livesearch/scope.ts';

export type FacetSurface = 'paged' | 'legacy';

interface PagedData {
  facetConfigurationsCS: {
    items: Array<{
      id: string;
      title: string | null;
      attributeCode: string | null;
      displayMode: string | null;
      valueMaxCount: number | null;
      valueSort: { type: string | null } | null;
      aggregation: { aggregationType: string | null } | null;
      multiValueMatchMode: string | null;
      position: number | null;
    } | null> | null;
    totalCount: number | null;
  } | null;
}

interface PagedVars extends Record<string, unknown> {
  input: {
    filter: { scope: { scopeType: 'STORE_VIEW'; scopeId: string } };
    pageSize: number;
    currentPage: number;
  };
}

const PAGED_DOCUMENT = defineDocument<PagedData, PagedVars>(
  'query LbAdminFacetConfigurations($input: FacetConfigurationQueryInputCS!) { facetConfigurationsCS(input: $input) { items { id title attributeCode displayMode valueMaxCount valueSort { type } aggregation { aggregationType } multiValueMatchMode position } totalCount } }',
  { api: 'admin' },
);

interface LegacyData {
  facetsConfiguration: {
    facetsConfig: Array<{
      title: string | null;
      attributeCode: string | null;
      facetType: string | null;
      maxValue: number | null;
      multiSelectOperator: string | null;
      aggregationType: string | null;
      sortType: string | null;
      position: number | null;
    } | null> | null;
  } | null;
}

const LEGACY_DOCUMENT = defineDocument<LegacyData, Record<string, never>>(
  'query LbAdminFacetsLegacy { facetsConfiguration { facetsConfig { title attributeCode facetType maxValue multiSelectOperator aggregationType sortType position } } }',
  { api: 'admin' },
);

interface MetadataData {
  productAttributeMetadata: {
    attributes: Array<{
      attributeCode: string | null;
      label: string | null;
      dataType: string | null;
      filterableInSearch: boolean | null;
      deleted: boolean | null;
    } | null> | null;
  } | null;
}

/** All attributes, unfiltered: the flags are what the comparison needs. */
const METADATA_DOCUMENT = defineDocument<MetadataData, Record<string, never>>(
  'query LbAdminAttributeMetadata { productAttributeMetadata { attributes { attributeCode label dataType filterableInSearch deleted } } }',
  { api: 'admin' },
);

/** Facets per request of the paged surface. */
export const FACET_PAGE_SIZE = 100;
/** Most pages one call follows (300 facets); a store view with more gets a note, not more requests. */
export const FACET_MAX_PAGES = 3;

/** A facet configuration reduced to what both surfaces share; values are the service's own words. */
export interface FacetConfig {
  readonly attribute: string;
  readonly title: string;
  readonly display: string;
  readonly position: number | null;
  readonly maxValues: number | null;
  readonly sort: string;
  readonly aggregation: string;
  readonly match: string;
}

export interface FacetConfigRead {
  readonly surface: FacetSurface | 'none';
  readonly facets: FacetConfig[];
  /** False when the paged surface has more facets than the pages read. */
  readonly complete: boolean;
  /** Facets the paged surface reports in total, when it was read. */
  readonly totalCount: number | undefined;
  /** Admin requests this read sent (for tests and notes). */
  readonly pagesRead: number;
}

/**
 * Reads the facet configuration of the scope's store view. Paged surface first (up to `maxPages` pages of
 * `FACET_PAGE_SIZE`); when it holds nothing, the legacy surface (one request). So at most `maxPages` requests when
 * the paged surface has data and 2 when it has none. Not cached: a diagnosis should see a change just made.
 */
export async function readFacetConfig(
  ctx: ToolContext,
  scope: StoreScope,
  maxPages: number = FACET_MAX_PAGES,
): Promise<FacetConfigRead> {
  const size = Math.min(FACET_PAGE_SIZE, ctx.limits.maxRows);
  const scopeId = scope.api === 'optimizer' ? '' : scope.storeViewCode;
  const facets: FacetConfig[] = [];
  let totalCount: number | undefined;
  let pagesRead = 0;
  let lastPageSize = 0;
  for (let page = 1; page <= maxPages; page++) {
    const { data } = await queryAdmin(
      ctx,
      scope,
      PAGED_DOCUMENT,
      {
        input: { filter: { scope: { scopeType: 'STORE_VIEW', scopeId } }, pageSize: size, currentPage: page },
      },
      { cache: false },
    );
    pagesRead++;
    const result = data.facetConfigurationsCS;
    const items = (result?.items ?? []).filter((i) => i !== null);
    lastPageSize = items.length;
    totalCount = typeof result?.totalCount === 'number' ? result.totalCount : totalCount;
    for (const i of items) {
      facets.push({
        attribute: i.attributeCode ?? '',
        title: i.title ?? '',
        display: i.displayMode ?? '',
        position: i.position ?? null,
        maxValues: i.valueMaxCount ?? null,
        sort: i.valueSort?.type ?? '',
        aggregation: i.aggregation?.aggregationType ?? '',
        match: i.multiValueMatchMode ?? '',
      });
    }
    if (items.length < size || (totalCount !== undefined && facets.length >= totalCount)) break;
  }
  if (facets.length > 0) {
    // With a total, complete when every facet was read; without one, only when the last page was not full.
    const complete = totalCount !== undefined ? facets.length >= totalCount : lastPageSize < size;
    return { surface: 'paged', facets, complete, totalCount, pagesRead };
  }
  const { data } = await queryAdmin(ctx, scope, LEGACY_DOCUMENT, {}, { cache: false });
  const legacy = (data.facetsConfiguration?.facetsConfig ?? []).filter((f) => f !== null);
  if (legacy.length === 0) return { surface: 'none', facets: [], complete: true, totalCount, pagesRead };
  return {
    surface: 'legacy',
    facets: legacy.map((f) => ({
      attribute: f.attributeCode ?? '',
      title: f.title ?? '',
      display: f.facetType ?? '',
      position: f.position ?? null,
      maxValues: f.maxValue ?? null,
      sort: f.sortType ?? '',
      aggregation: f.aggregationType ?? '',
      match: f.multiSelectOperator ?? '',
    })),
    complete: true,
    totalCount,
    pagesRead,
  };
}

export interface AttributeFlags {
  readonly attribute: string;
  readonly label: string;
  readonly dataType: string;
  readonly filterableInSearch: boolean;
  readonly deleted: boolean;
}

/** One request: every attribute with the flags the comparison needs. */
export async function readAttributeFlags(ctx: ToolContext, scope: StoreScope): Promise<AttributeFlags[]> {
  const { data } = await queryAdmin(ctx, scope, METADATA_DOCUMENT, {}, { cache: false });
  return (data.productAttributeMetadata?.attributes ?? [])
    .filter(
      (a): a is NonNullable<typeof a> =>
        a !== null && typeof a.attributeCode === 'string' && a.attributeCode !== '',
    )
    .map((a) => ({
      attribute: a.attributeCode ?? '',
      label: a.label ?? '',
      dataType: a.dataType ?? '',
      filterableInSearch: a.filterableInSearch === true,
      deleted: a.deleted === true,
    }));
}
