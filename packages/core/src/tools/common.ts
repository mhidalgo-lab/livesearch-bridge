// SPDX-License-Identifier: Apache-2.0
// The shared argument vocabulary (docs/dev/tool-conventions.md, "Arguments"). One name per concept, defined once:
// tools import these instead of declaring their own, and a test refuses argument names outside this list.
import { z } from 'zod';
import type { ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { categoryResolutionOutput, resolveCategoryPath } from '../livesearch/categories.ts';
import { type FilterArg, filterSchema, sortSchema } from '../livesearch/filters.ts';
import {
  type CommerceScope,
  customerGroupHash,
  isCustomerGroup,
  requireCommerceScope,
  type StoreScope,
  withCustomerGroup,
} from '../livesearch/scope.ts';
import { categoryLink, searchLink } from '../livesearch/storefront.ts';

export const scopeArg: z.ZodOptional<z.ZodString> = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/)
  .optional()
  .describe(
    'Configured scope name (store, view, customer group). Default: the default scope; whoami lists them.',
  );

export const customerGroupArg: z.ZodOptional<z.ZodString> = z
  .string()
  .refine(isCustomerGroup, 'a numeric customer group id or its sha1 hex hash')
  .optional()
  .describe(
    "Customer group to search as: numeric id (0 = guest, not logged in) or its sha1 hash. Default: the scope's.",
  );

export const customerGroupsArg: z.ZodOptional<z.ZodArray<z.ZodString>> = z
  .array(z.string().refine(isCustomerGroup, 'a numeric customer group id or its sha1 hex hash'))
  .min(2)
  .max(3)
  .optional()
  .describe(
    'Two or three customer groups to compare for one scope (numeric ids such as ["0","2"] or sha1 hashes). Use instead of customer_group.',
  );

export const phraseArg: z.ZodDefault<z.ZodString> = z
  .string()
  .max(256)
  .default('')
  .describe('Search phrase. Empty string browses (use with category_path or filters).');

export const categoryPathArg: z.ZodOptional<z.ZodString> = z
  .string()
  .min(1)
  .max(256)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'a category URL path such as men/tops, or a category name')
  .optional()
  .describe(
    'Category URL path (e.g. camping/tents) or category name (e.g. Tents); a name is resolved to its path through the category tree. Not a category id.',
  );

export const filtersArg: z.ZodDefault<z.ZodArray<z.ZodType<FilterArg>>> = z
  .array(filterSchema)
  .max(20)
  .default([])
  .describe('Attribute filters, ANDed.');

export const sortArg: z.ZodDefault<z.ZodArray<typeof sortSchema>> = z
  .array(sortSchema)
  .max(3)
  .default([])
  .describe(
    'Sort order. Default: relevance. relevance only ranks when there is a phrase; position only orders within a category (category_path).',
  );

export const skuArg: z.ZodString = z
  .string()
  .min(1)
  .max(128)
  .describe('Product SKU, exactly as in the catalog.');

export const limitArg = (max = 100, def = 20): z.ZodDefault<z.ZodNumber> =>
  z.number().int().min(1).max(max).default(def).describe(`Rows per page (1-${max}).`);

export const pagesArg = (max = 5, def = 1): z.ZodDefault<z.ZodNumber> =>
  z
    .number()
    .int()
    .min(1)
    .max(max)
    .default(def)
    .describe(`Pages of results to read (1-${max}); each page is one Live Search request.`);

export const cursorArg: z.ZodOptional<z.ZodString> = z
  .string()
  .max(1024)
  .optional()
  .describe('nextCursor from the previous page.');

export const formatArg: z.ZodDefault<z.ZodEnum<{ auto: 'auto'; table: 'table'; csv: 'csv'; json: 'json' }>> =
  z.enum(['auto', 'table', 'csv', 'json']).default('auto').describe('Data block format.');

/** Every argument name a tool may use (the vocabulary lint). */
export const ARGUMENT_VOCABULARY: readonly string[] = Object.freeze([
  'scope',
  'customer_group',
  'phrase',
  'category_path',
  'filters',
  'sort',
  'sku',
  'limit',
  'cursor',
  'format',
  'include_facets',
  'option_ids',
  'refine',
  'kind',
  'contains',
  'probe',
  'compare',
  'parent_path',
  'depth',
  'attribute',
  'value',
  'pages',
  'queries',
  'customer_groups',
  'status',
  'condition_text',
  'skus',
  'id',
  'term',
  'type',
  'sections',
  'from',
  'to',
  'include_unfaceted',
  'dry_run',
  'anchor',
  'terms',
  'add_terms',
  'remove_terms',
  'name',
  'description',
  'conditions',
  'match',
  'actions',
  'remove_skus',
  'scheduled',
  'clear_schedule',
]);

/** The scope a call runs in: the named (or default) scope with an optional customer group override. */
export function resolveScope(
  ctx: ToolContext,
  input: { scope?: string | undefined; customer_group?: string | undefined },
): StoreScope {
  return withCustomerGroup(ctx.scopes.get(input.scope), input.customer_group);
}

/** Like `resolveScope`, for tools that need a customer group or a Catalog Service-only query (refuses optimizer). */
export function resolveCommerceScope(
  ctx: ToolContext,
  input: { scope?: string | undefined; customer_group?: string | undefined },
  what: string,
): CommerceScope {
  return requireCommerceScope(resolveScope(ctx, input), what);
}

/**
 * Filters for a call with an optional `category_path`: the path (resolved from a name through the category tree when
 * needed, P2-02) becomes a `categoryPath` filter in front of the caller's filters. Costs at most one request (the
 * tree), none when it is cached or the scope cannot read it.
 */
export async function withCategoryFilter(
  ctx: ToolContext,
  scope: StoreScope,
  categoryPath: string | undefined,
  filters: readonly FilterArg[],
): Promise<{
  filters: FilterArg[];
  path: string | undefined;
  notes: string[];
  blocks: Array<{ source: string; rows: Record<string, unknown>[]; columns: string[] }>;
  /** Goes into the tool's `structured`. */
  structured: ReturnType<typeof categoryResolutionOutput>['structured'];
}> {
  if (categoryPath === undefined)
    return { filters: [...filters], path: undefined, notes: [], blocks: [], structured: {} };
  const resolved = await resolveCategoryPath(ctx, scope, categoryPath);
  const out = categoryResolutionOutput(categoryPath, resolved);
  return {
    filters: [{ attribute: 'categoryPath', eq: resolved.path }, ...filters],
    path: resolved.path,
    ...out,
  };
}

/**
 * One scope per customer group for `customer_groups` (2-3 groups, one scope). Refuses `customer_group` alongside and
 * the same group twice (an id and its own hash are the same group).
 */
export async function resolveGroupScopes(
  ctx: ToolContext,
  input: { scope?: string | undefined; customer_group?: string | undefined },
  groups: readonly string[],
): Promise<CommerceScope[]> {
  if (input.customer_group !== undefined) {
    throw new LbError(ErrorCode.InputInvalid, 'Use customer_group or customer_groups, not both.', {
      hint: 'Pass customer_groups alone to compare groups, or customer_group for one group.',
    });
  }
  const base = requireCommerceScope(ctx.scopes.get(input.scope), 'Comparing customer groups');
  const hashes = await Promise.all(groups.map((g) => customerGroupHash(g)));
  if (new Set(hashes).size !== groups.length) {
    throw new LbError(ErrorCode.InputInvalid, 'customer_groups names the same customer group twice.', {
      hint: 'Give two or three different customer groups.',
    });
  }
  return groups.map((g) => withCustomerGroup(base, g) as CommerceScope);
}

/**
 * Storefront page links for a phrase and a category (P2-09), only when the scope has a storefront. `structured` holds
 * every link. `notes` holds only links made of caller input and configuration: the search page for the phrase, and
 * the category page when the category path is exactly what the caller gave. A path resolved from the category tree is
 * catalog text, so its link stays in structured content (T13).
 */
export function pageLinks(
  scope: StoreScope,
  phrase: string,
  categoryInput: string | undefined,
  categoryResolved: string | undefined,
): { structured: Record<string, string>; notes: string[] } {
  const sf = scope.storefront;
  const structured: Record<string, string> = {};
  const notes: string[] = [];
  if (sf === undefined) return { structured, notes };
  const search = searchLink(sf, phrase);
  if (search !== undefined) {
    structured['search'] = search;
    notes.push(`Storefront search page: ${search}`);
  }
  const category = categoryLink(sf, categoryResolved);
  if (category !== undefined) {
    structured['category'] = category;
    if (categoryResolved === categoryInput) notes.push(`Storefront category page: ${category}`);
    else notes.push('The storefront category page link is in structuredContent.links.');
  }
  return { structured, notes };
}
