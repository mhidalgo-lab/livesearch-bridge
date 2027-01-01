// SPDX-License-Identifier: Apache-2.0
// Typed filter and sort arguments to `SearchClauseInput` / `ProductSearchSortInput` variables (THREAT_MODEL T2):
// nothing a caller sends is ever spliced into a document. Attribute names are checked against the scope's
// `attributeMetadata` when it can be read, with a "did you mean" hint.
import { z } from 'zod';
import type { ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { peekCached, queryLiveSearch } from '../graphql/client.ts';
import {
  ATTRIBUTE_METADATA,
  type AttributeMetadataData,
  type ProductSearchSortInput,
  type SearchClauseInput,
} from './documents.ts';
import type { StoreScope } from './scope.ts';

export const ATTRIBUTE_RE: RegExp = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

/**
 * System attributes the search service understands although `attributeMetadata` may not list them (docs/RESEARCH.md
 * §3). They are never refused by the metadata check.
 */
export const SYSTEM_FILTER_ATTRIBUTES: readonly string[] = Object.freeze([
  'categoryPath',
  'categoryIds',
  'categories',
  'sku',
  'visibility',
  'inStock',
  'price',
]);

export const SYSTEM_SORT_ATTRIBUTES: readonly string[] = Object.freeze([
  'relevance',
  'position',
  'name',
  'price',
]);

/** Visibility values the catalog uses (docs/RESEARCH.md §3). */
export const VISIBILITY: { readonly search: string[]; readonly catalog: string[] } = Object.freeze({
  search: ['Search', 'Catalog, Search'],
  catalog: ['Catalog', 'Catalog, Search'],
});

export const filterSchema: z.ZodType<FilterArg> = z
  .object({
    attribute: z.string().regex(ATTRIBUTE_RE, 'an attribute code: letters, digits, _ or .'),
    eq: z.string().max(256).optional().describe('Exact value.'),
    in: z.array(z.string().max(256)).min(1).max(50).optional().describe('Any of these values.'),
    from: z.number().optional().describe('Range start (numeric attributes such as price).'),
    to: z.number().optional().describe('Range end.'),
  })
  .refine(
    (f) =>
      [f.eq !== undefined, f.in !== undefined, f.from !== undefined || f.to !== undefined].filter(Boolean)
        .length === 1,
    {
      message: 'give exactly one of eq, in, or from/to',
    },
  );

export interface FilterArg {
  attribute: string;
  eq?: string | undefined;
  in?: string[] | undefined;
  from?: number | undefined;
  to?: number | undefined;
}

export interface SortArg {
  attribute: string;
  direction: 'ASC' | 'DESC';
}

export const sortSchema: z.ZodType<SortArg, { attribute: string; direction?: 'ASC' | 'DESC' | undefined }> =
  z.object({
    attribute: z.string().regex(ATTRIBUTE_RE, 'an attribute code'),
    direction: z.enum(['ASC', 'DESC']).default('ASC'),
  });

export function toClauses(filters: readonly FilterArg[]): SearchClauseInput[] {
  return filters.map((f) => {
    if (f.eq !== undefined) return { attribute: f.attribute, eq: f.eq };
    if (f.in !== undefined) return { attribute: f.attribute, in: [...f.in] };
    return {
      attribute: f.attribute,
      range: {
        ...(f.from === undefined ? {} : { from: f.from }),
        ...(f.to === undefined ? {} : { to: f.to }),
      },
    };
  });
}

export function toSort(sort: readonly SortArg[]): ProductSearchSortInput[] {
  return sort.map((s) => ({ attribute: s.attribute, direction: s.direction }));
}

export interface AttributeInfo {
  readonly attribute: string;
  readonly label: string;
  readonly numeric: boolean;
}

export interface AttributeMetadata {
  readonly filterable: readonly AttributeInfo[];
  readonly sortable: readonly AttributeInfo[];
}

function entries(
  list:
    | readonly ({ attribute?: string | null; label?: string | null; numeric?: boolean | null } | null)[]
    | null
    | undefined,
): AttributeInfo[] {
  return (
    (list ?? [])
      // A code that is not a valid attribute name can never be filtered on, and is not passed on to anyone.
      .filter(
        (e): e is NonNullable<typeof e> =>
          e !== null && typeof e.attribute === 'string' && ATTRIBUTE_RE.test(e.attribute),
      )
      .map((e) => ({ attribute: e.attribute as string, label: e.label ?? '', numeric: e.numeric === true }))
  );
}

function toMetadata(data: AttributeMetadataData): AttributeMetadata {
  return {
    filterable: entries(data.attributeMetadata?.filterableInSearch),
    sortable: entries(data.attributeMetadata?.sortable),
  };
}

/** Attribute metadata for a scope, cached per scope fingerprint by the host (one request when cold). */
export async function loadAttributeMetadata(
  ctx: ToolContext,
  scope: StoreScope,
): Promise<{ metadata: AttributeMetadata; cached: boolean }> {
  const { data, cachedAgeMs } = await queryLiveSearch(ctx, scope, ATTRIBUTE_METADATA, {});
  // A null beside field errors is not an empty list: it would make every attribute look unknown.
  if (data.attributeMetadata == null)
    throw new LbError(ErrorCode.UpstreamError, 'Live Search returned no attribute metadata.', {
      hint: 'Try again shortly.',
    });
  return { metadata: toMetadata(data), cached: cachedAgeMs !== undefined };
}

/** Attribute metadata when it is already in the response cache; `undefined` when cold. Never makes a request. */
export async function peekAttributeMetadata(
  ctx: ToolContext,
  scope: StoreScope,
): Promise<AttributeMetadata | undefined> {
  const hit = await peekCached(ctx, scope, ATTRIBUTE_METADATA, {});
  return hit === undefined ? undefined : toMetadata(hit.data);
}

/** Levenshtein distance, bounded to short attribute codes. */
function distance(a: string, b: string): number {
  const x = a.toLowerCase().slice(0, 64);
  const y = b.toLowerCase().slice(0, 64);
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (cur[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (x[i - 1] === y[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[y.length] ?? 0;
}

export function closest(name: string, candidates: readonly string[], max = 3): string[] {
  return candidates
    .map((c) => ({ c, d: distance(name, c) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(name.length / 3)))
    .sort((a, b) => a.d - b.d)
    .slice(0, max)
    .map((x) => x.c);
}

/**
 * Refuses filter and sort attributes the scope does not know, before the search is sent. Metadata that cannot be
 * read (an endpoint without `attributeMetadata`) skips the check and says so, never failing the search on it.
 */
export async function checkAttributes(
  ctx: ToolContext,
  scope: StoreScope,
  filters: readonly FilterArg[],
  sort: readonly SortArg[],
): Promise<{ notes: string[] }> {
  const custom =
    filters.some((f) => !SYSTEM_FILTER_ATTRIBUTES.includes(f.attribute)) ||
    sort.some((s) => !SYSTEM_SORT_ATTRIBUTES.includes(s.attribute));
  if (!custom) return { notes: [] };
  let metadata: AttributeMetadata;
  try {
    metadata = (await loadAttributeMetadata(ctx, scope)).metadata;
  } catch (error) {
    if (error instanceof LbError && error.code === ErrorCode.BudgetExhausted) throw error;
    return {
      notes: ['Attribute names were not checked: attribute metadata could not be read for this scope.'],
    };
  }
  const filterable = metadata.filterable.map((a) => a.attribute);
  const sortable = metadata.sortable.map((a) => a.attribute);
  for (const f of filters) {
    if (SYSTEM_FILTER_ATTRIBUTES.includes(f.attribute) || filterable.includes(f.attribute)) continue;
    const near = closest(f.attribute, [...filterable, ...SYSTEM_FILTER_ATTRIBUTES]);
    throw new LbError(
      ErrorCode.InputInvalid,
      `"${f.attribute}" is not filterable in search for this scope.`,
      {
        // Suggestions are attribute codes from the catalog: they go in the enveloped details, never in the hint.
        hint: `${near.length ? 'Did you mean one of the suggestions in details? ' : ''}Run list_search_attributes for the full list. An attribute must be marked filterable in search in the commerce admin, then re-synced, before Live Search can filter on it.`,
        details: { attribute: f.attribute, suggestions: near },
      },
    );
  }
  for (const s of sort) {
    if (SYSTEM_SORT_ATTRIBUTES.includes(s.attribute) || sortable.includes(s.attribute)) continue;
    const near = closest(s.attribute, [...sortable, ...SYSTEM_SORT_ATTRIBUTES]);
    throw new LbError(ErrorCode.InputInvalid, `"${s.attribute}" is not sortable for this scope.`, {
      hint: `${near.length ? 'Did you mean one of the suggestions in details? ' : ''}Run list_search_attributes for the sortable attributes.`,
      details: { attribute: s.attribute, suggestions: near },
    });
  }
  return { notes: [] };
}
