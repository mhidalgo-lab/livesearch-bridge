// SPDX-License-Identifier: Apache-2.0
// "Why is this facet or filter value missing, or why is its count surprising?" A short, bounded sequence of checks
// over attribute metadata, the facets a search returns, one filter probe and, for a SKU, its own value. A check that
// could not be asked is "unknown", never a guess. Attribute codes, values and labels are upstream or caller text:
// they appear in data blocks only, never in the summary or notes.
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, isLbError } from '../../errors.ts';
import { queryLiveSearch } from '../../graphql/client.ts';
import { PRODUCTS_BY_SKU, type SearchClauseInput } from '../../livesearch/documents.ts';
import {
  ATTRIBUTE_RE,
  type AttributeMetadata,
  closest,
  loadAttributeMetadata,
  SYSTEM_FILTER_ATTRIBUTES,
  SYSTEM_SORT_ATTRIBUTES,
  toClauses,
} from '../../livesearch/filters.ts';
import { attributeRows, facetColumns, facetRows } from '../../livesearch/normalize.ts';
import { type CommerceScope, describeScope } from '../../livesearch/scope.ts';
import { INCOMPLETE_ANSWER, matched } from '../../livesearch/search-read.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { readFacetConfig } from '../admin/facet-config.ts';
import { adminReadAllowed } from '../admin/gate.ts';
import {
  categoryPathArg,
  customerGroupArg,
  phraseArg,
  resolveCommerceScope,
  scopeArg,
  skuArg,
  withCategoryFilter,
} from '../common.ts';
import { probe } from '../probe.ts';
import { runProductSearch } from '../search/run.ts';

type Status = 'pass' | 'fail' | 'unknown' | 'skipped';

interface Check {
  readonly check: string;
  readonly status: Status;
  readonly detail: string;
}

/** Buckets per facet the output keeps (see `facetRows`). */
const BUCKET_CAP = 50;

const input = z.object({
  attribute: z
    .string()
    .regex(ATTRIBUTE_RE, 'an attribute code: letters, digits, _ or .')
    .describe('Attribute code of the facet or filter to investigate, e.g. color or material.'),
  value: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe('A bucket value or title expected in the facet, e.g. Green. Omit to check the facet only.'),
  phrase: phraseArg,
  category_path: categoryPathArg,
  sku: skuArg
    .optional()
    .describe('A SKU that should carry the value or appear in the results; its own value is read.'),
  scope: scopeArg,
  customer_group: customerGroupArg,
});

export const diagnoseFacet: ToolDefinition = defineTool({
  name: 'diagnose_facet',
  title: 'Diagnose a facet',
  description:
    'Diagnose a facet that is missing or has no bucket for a value, or a bucket count that looks wrong: tests whether the attribute is returned as a facet, the value has a bucket, filtering on the value gives the same count, and what a given SKU carries. Verdict per check. Use get_facets to just list facets and list_search_attributes to look up codes. Not paged. Cold call: up to 8 Live Search requests. The last 2 read get_facet_config data, only for the admin group.',
  kind: 'read',
  group: 'diagnostics',
  // Six without the admin tier; with it, up to two more: one page of facet configuration and, when that surface
  // holds nothing, the legacy one (ADR-0020).
  cost: 8,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveCommerceScope(ctx, args, 'diagnose_facet');
    const checks: Check[] = [];
    const notes: string[] = [];
    const attribute = args.attribute;

    const ask = async <T>(fn: () => Promise<T>): Promise<T | { error: string }> => {
      try {
        return await fn();
      } catch (error) {
        if (isLbError(error) && error.code === ErrorCode.BudgetExhausted) throw error;
        return { error: isLbError(error) ? error.code : ErrorCode.Internal };
      }
    };
    const unknown = (check: string, r: { error: string }) =>
      checks.push({ check, status: 'unknown', detail: `could not be checked (${r.error})` });

    // The category is resolved first: an ambiguous or unknown name ends the call with a precise error.
    const category = await withCategoryFilter(ctx, scope, args.category_path, []);
    notes.push(...category.notes);
    const base = toClauses(category.filters);
    const blocks: Array<
      | { source: string; rows: Record<string, unknown>[]; columns: string[] }
      | { source: string; text: string }
    > = [...category.blocks];

    // 1. Attribute metadata.
    const system = SYSTEM_FILTER_ATTRIBUTES.includes(attribute);
    let filterable: boolean | undefined;
    const meta = await ask(() => loadAttributeMetadata(ctx, scope));
    if ('error' in meta) {
      unknown('attribute metadata', meta);
    } else {
      filterable = system || meta.metadata.filterable.some((a) => a.attribute === attribute);
      checks.push(...metadataChecks(attribute, system, meta.metadata));
    }

    // 2. Facets returned for the phrase or category.
    let bucketCount: number | undefined;
    let valueBucket: { value: string; count: number | undefined; buckets: number } | undefined;
    const search = await ask(() =>
      runProductSearch(ctx, scope, { phrase: args.phrase, filter: base, page_size: 1 }),
    );
    let resultTotal: number | undefined;
    if ('error' in search) {
      unknown('facet in the results', search);
    } else {
      const productSearch = search.data.productSearch;
      resultTotal = typeof productSearch?.total_count === 'number' ? productSearch.total_count : undefined;
      const { rows } = facetRows(productSearch?.facets);
      const own = rows.filter((r) => r.attribute === attribute);
      const raw = (productSearch?.facets ?? []).find((f) => f?.attribute === attribute);
      const rawBuckets = (raw?.buckets ?? []).filter((b) => b !== null).length;
      const total = resultTotal === undefined ? 'unknown number of' : String(resultTotal);
      const noFacet = raw === undefined || rawBuckets === 0;
      if (noFacet && (!Array.isArray(productSearch?.facets) || search.warnings.length > 0)) {
        unknown('facet in the results', { error: INCOMPLETE_ANSWER });
      } else if (noFacet) {
        checks.push({
          check: 'facet in the results',
          status: 'fail',
          detail: `no facet for this attribute among ${rows.length === 0 ? 'no' : new Set(rows.map((r) => r.attribute)).size} facet(s) returned for ${total} matching product(s): it is not configured as a facet in the Live Search admin, or none of the matching products has a value for it${resultTotal === 0 ? ' (the phrase or category matches no products at all)' : ''}`,
        });
      } else {
        bucketCount = rawBuckets;
        const capped = rawBuckets > BUCKET_CAP;
        checks.push({
          check: 'facet in the results',
          status: 'pass',
          detail: `${rawBuckets} bucket(s) for ${total} matching product(s)${capped ? `; only the first ${BUCKET_CAP} are shown (the per-facet cap)` : ''}`,
        });
        blocks.push({
          source: 'facet buckets',
          rows: own.map((r) => ({ ...r, count: r.count ?? '' })),
          columns: facetColumns(own).filter((c) => c !== 'attribute'),
        });
        if (args.value !== undefined) {
          const wanted = args.value;
          const exact = own.find((r) => r.value === wanted);
          const loose = exact ?? own.find((r) => r.value.toLowerCase() === wanted.toLowerCase());
          if (loose !== undefined) {
            // Categories can share a path: a filter on the path matches the products of all of them (docs/RESEARCH.md §3).
            const same = own.filter((r) => r.value === loose.value);
            const counts = same.map((r) => r.count).filter((c) => c !== undefined);
            valueBucket = {
              value: loose.value,
              count: counts.length === same.length ? counts.reduce((a, b) => a + b, 0) : undefined,
              buckets: same.length,
            };
            checks.push({
              check: 'value among the buckets',
              status: 'pass',
              detail: `bucket "${loose.value}" with count ${valueBucket.count ?? 'unknown'}${same.length > 1 ? ` (${same.length} categories share this path; their counts are added)` : ''}${exact === undefined ? ' (matched ignoring case: the filter value must be written exactly as the bucket)' : ''}`,
            });
          } else if (capped) {
            checks.push({
              check: 'value among the buckets',
              status: 'unknown',
              detail: `not in the first ${BUCKET_CAP} of ${rawBuckets} buckets that are shown; it may be one of the ones left out`,
            });
          } else {
            const near = closest(
              wanted,
              own.map((r) => r.value),
            );
            checks.push({
              check: 'value among the buckets',
              status: 'fail',
              detail: `no bucket for this value among ${rawBuckets}${near.length ? `; close values: ${near.join(', ')}` : ''}: no matching product carries it, or the value is spelled differently in the catalog`,
            });
          }
        }
      }
    }
    if (args.value === undefined) {
      checks.push({ check: 'value among the buckets', status: 'skipped', detail: 'no value given' });
    }

    // 3. Count when filtering on the value, against the bucket count.
    if (args.value === undefined) {
      checks.push({ check: 'count when filtering', status: 'skipped', detail: 'no value given' });
    } else if (filterable === false) {
      checks.push({
        check: 'count when filtering',
        status: 'skipped',
        detail: 'the attribute is not filterable in search, so a filter on it would be refused',
      });
    } else {
      // Filter on the bucket's own spelling when it matched ignoring case, so a case slip is not reported as a count gap.
      const clause: SearchClauseInput = { attribute, eq: valueBucket?.value ?? args.value };
      const filtered = await ask(() => probe(ctx, scope, args.phrase, [...base, clause]));
      if ('error' in filtered) unknown('count when filtering', filtered);
      else if (filtered.total === undefined) unknown('count when filtering', { error: INCOMPLETE_ANSWER });
      else {
        const n = filtered.total;
        if (valueBucket !== undefined && valueBucket.count === undefined) {
          checks.push({
            check: 'count when filtering',
            status: 'unknown',
            detail: `${n} product(s) with the value; its bucket came back without a count, so there is nothing to compare`,
          });
        } else if (valueBucket?.count !== undefined) {
          // A product in two categories with the same path is in both buckets, but the filter finds it once.
          const agrees =
            n === valueBucket.count || (valueBucket.buckets > 1 && n > 0 && n < valueBucket.count);
          checks.push({
            check: 'count when filtering',
            status: agrees ? 'pass' : 'fail',
            detail:
              n === valueBucket.count
                ? `${n} product(s) with the value, the same as the bucket count`
                : agrees
                  ? `${n} product(s) with the value, fewer than the ${valueBucket.count} of its buckets together: a product can be in several categories that share the path`
                  : `${n} product(s) with the value, but the bucket says ${valueBucket.count}: counts can differ when the facet is computed over a different set, or the index changed between the two requests`,
          });
        } else {
          checks.push({
            check: 'count when filtering',
            status: 'fail',
            detail:
              n > 0
                ? `${n} product(s) have the value, but it has no bucket: ${bucketCount === undefined ? 'the attribute is not returned as a facet here' : 'the bucket may be beyond the per-facet limit or the facet may be configured with fewer buckets'}`
                : 'no product in this result set has the value (filtering on it gives zero), so no bucket is expected',
          });
        }
      }
    }

    // 4. A SKU: its own value, and whether it is in the result set.
    if (args.sku === undefined) {
      checks.push({ check: 'SKU value', status: 'skipped', detail: 'no sku given' });
      checks.push({ check: 'SKU in the results', status: 'skipped', detail: 'no sku given' });
    } else {
      await skuChecks(ctx, scope, args.sku, attribute, args.value, args.phrase, base, checks, ask, unknown);
    }

    if (adminReadAllowed(ctx, scope, 'get_facet_config')) {
      await adminFacetCheck(ctx, scope, attribute, filterable, checks, notes, ask, unknown);
    } else {
      notes.push(
        'Facet configuration (which attributes are facets, their order and bucket limits) cannot be read with the storefront key, so it is not checked here. It lives in the Live Search admin; with an admin credential on the scope and the admin tool group, this tool reads it.',
      );
    }
    if (resultTotal === undefined && !('error' in search)) {
      notes.push('The search did not report a total count, so counts were not compared with it.');
    }
    return finish(ctx, scope, attribute, checks, notes, blocks, category.structured);
  },
});

/** The facet configuration of the attribute in the admin (one page of the paged surface, else the legacy one). */
async function adminFacetCheck(
  ctx: ToolContext,
  scope: CommerceScope,
  attribute: string,
  filterable: boolean | undefined,
  checks: Check[],
  notes: string[],
  ask: <T>(fn: () => Promise<T>) => Promise<T | { error: string }>,
  unknown: (check: string, r: { error: string }) => number,
): Promise<void> {
  const name = 'facet configured in the admin';
  const read = await ask(() => readFacetConfig(ctx, scope, 1));
  if ('error' in read) {
    unknown(name, read);
    return;
  }
  const own = read.facets.find((f) => f.attribute === attribute);
  if (own !== undefined) {
    const position = own.position === null ? 'no position' : `position ${own.position}`;
    const base = `configured as a facet (${read.surface} surface): title "${own.title}", display ${own.display || 'unknown'}, ${position}, bucket limit ${own.maxValues ?? 'unknown'}`;
    checks.push({
      check: name,
      status: filterable === false ? 'fail' : 'pass',
      detail:
        filterable === false
          ? `${base}; but the attribute is not filterable in search, so the facet cannot return values`
          : base,
    });
  } else if (read.facets.length === 0) {
    checks.push({
      check: name,
      status: 'fail',
      detail:
        'no facet is configured for this store view on either admin surface (paged and legacy are both empty): no attribute is returned as a facet',
    });
  } else if (!read.complete) {
    checks.push({
      check: name,
      status: 'unknown',
      detail: `not among the first ${read.facets.length} of ${read.totalCount ?? 'more'} facet configurations read; it may be further down (get_facet_config reads more)`,
    });
  } else {
    checks.push({
      check: name,
      status: 'fail',
      detail: `no facet configuration for this attribute among ${read.facets.length} configured for this store view (${read.surface} surface): add one in the Live Search admin${filterable === false ? ' after making the attribute filterable in search' : ''}`,
    });
  }
  notes.push("Facet configuration was read live from the Live Search admin API for this scope's store view.");
}

/** Attribute metadata checks: filterable (with "did you mean"), sortable, numeric. */
function metadataChecks(attribute: string, system: boolean, metadata: AttributeMetadata): Check[] {
  const out: Check[] = [];
  const info = metadata.filterable.find((a) => a.attribute === attribute);
  if (system || info) {
    out.push({
      check: 'filterable in search',
      status: 'pass',
      detail: system
        ? 'a system attribute the search service always accepts'
        : `filterable in search, label "${info?.label ?? ''}"`,
    });
  } else {
    const near = closest(attribute, [
      ...metadata.filterable.map((a) => a.attribute),
      ...SYSTEM_FILTER_ATTRIBUTES,
    ]);
    out.push({
      check: 'filterable in search',
      status: 'fail',
      detail: `not filterable in search for this scope${near.length ? `; did you mean ${near.join(', ')}?` : ''} An attribute must be marked filterable in search in the commerce admin and re-synced before it can be a facet or filter`,
    });
  }
  const sortable = metadata.sortable.find((a) => a.attribute === attribute);
  out.push({
    check: 'sortable',
    status: sortable || SYSTEM_SORT_ATTRIBUTES.includes(attribute) ? 'pass' : 'skipped',
    detail:
      sortable || SYSTEM_SORT_ATTRIBUTES.includes(attribute)
        ? 'sortable for this scope'
        : 'not sortable (informational: facets do not need it)',
  });
  const numeric =
    info?.numeric === true || metadata.sortable.some((a) => a.attribute === attribute && a.numeric);
  out.push({
    check: 'numeric',
    status: info || sortable ? 'pass' : 'skipped',
    detail:
      info || sortable
        ? numeric
          ? 'numeric: its facet is ranges or statistics, not exact values'
          : 'not numeric: its facet has one bucket per value'
        : 'attribute not in the metadata',
  });
  return out;
}

async function skuChecks(
  ctx: ToolContext,
  scope: CommerceScope,
  sku: string,
  attribute: string,
  value: string | undefined,
  phrase: string,
  base: SearchClauseInput[],
  checks: Check[],
  ask: <T>(fn: () => Promise<T>) => Promise<T | { error: string }>,
  unknown: (check: string, r: { error: string }) => number,
): Promise<void> {
  // The SKU's own value.
  if (scope.api !== 'catalog-service') {
    checks.push({
      check: 'SKU value',
      status: 'unknown',
      detail:
        "reading a SKU's attributes needs the catalog-service API; this scope uses the storefront search API",
    });
  } else {
    const r = await ask(() => queryLiveSearch(ctx, scope, PRODUCTS_BY_SKU, { skus: [sku] }));
    if ('error' in r) unknown('SKU value', r);
    else {
      const view = (r.data.products ?? []).find((p) => p?.sku === sku) ?? null;
      if (view === null && (!Array.isArray(r.data.products) || r.warnings.length > 0)) {
        unknown('SKU value', { error: INCOMPLETE_ANSWER });
      } else if (view === null) {
        checks.push({
          check: 'SKU value',
          status: 'fail',
          detail: 'no product with this SKU in this scope and customer group (matching is exact)',
        });
      } else {
        const own = attributeRows(view).find((a) => a['name'] === attribute);
        const ownValue = own?.['value'];
        if (own === undefined || ownValue === undefined) {
          checks.push({
            check: 'SKU value',
            status: 'fail',
            detail:
              'the product carries no value for this attribute (or it is not exported to the catalog view): it cannot be in the facet',
          });
        } else {
          const same = value === undefined ? undefined : ownValue.toLowerCase() === value.toLowerCase();
          checks.push({
            check: 'SKU value',
            status: same === false ? 'fail' : 'pass',
            detail:
              same === undefined
                ? `the product's value is "${ownValue}"`
                : same
                  ? `the product's value is "${ownValue}", the one asked about`
                  : `the product's value is "${ownValue}", not the one asked about`,
          });
        }
      }
    }
  }
  // Is the SKU in the result set the facet was computed over?
  const inSet = await ask(() => probe(ctx, scope, phrase, [...base, { attribute: 'sku', eq: sku }]));
  const ok = 'error' in inSet ? undefined : matched(inSet);
  if ('error' in inSet) unknown('SKU in the results', inSet);
  else if (ok === undefined) unknown('SKU in the results', { error: INCOMPLETE_ANSWER });
  else {
    checks.push({
      check: 'SKU in the results',
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? 'the SKU is in the result set for this phrase or category, so it counts in the facets'
        : 'the SKU is not in the result set for this phrase or category: it does not count in the facets (run diagnose_product_visibility)',
    });
  }
}

function finish(
  ctx: ToolContext,
  scope: CommerceScope,
  attribute: string,
  checks: Check[],
  notes: string[],
  blocks: Array<
    { source: string; rows: Record<string, unknown>[]; columns: string[] } | { source: string; text: string }
  >,
  extra: Readonly<Record<string, unknown>>,
) {
  const failed = checks.filter((c) => c.status === 'fail');
  const unknown = checks.filter((c) => c.status === 'unknown');
  const verdict =
    failed.length === 0 && unknown.length === 0
      ? 'no problem found'
      : failed.length > 0
        ? `${failed.length} check(s) failed: ${failed.map((c) => c.check).join(', ')}`
        : `${unknown.length} check(s) could not be run`;
  notes.push(
    'Checks reflect the search index now, or up to 30 seconds ago when _meta reports cache hits (LB_CACHE=off to avoid). Recent catalog changes can take minutes to appear, and cached storefront responses longer.',
  );
  return shapeResult(ctx, {
    summary: `Facet diagnosis in scope "${scope.name}", customer group ${scope.customerGroup}: ${verdict}.`,
    notes,
    // The attribute code is caller input echoed back: it goes in the data block, not the summary.
    blocks: [
      {
        source: 'checks',
        rows: checks.map((c) => ({ ...c, attribute })),
        columns: ['check', 'status', 'detail'],
      },
      ...blocks,
    ],
    structured: { scope: describeScope(scope), attribute, ...extra, verdict, items: checks },
  });
}
