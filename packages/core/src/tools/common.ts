// SPDX-License-Identifier: Apache-2.0
// The shared argument vocabulary (docs/dev/tool-conventions.md, "Arguments"). One name per concept, defined once:
// tools import these instead of declaring their own, and a test refuses argument names outside this list.
import { z } from 'zod';
import type { ToolContext } from '../context.ts';
import { type FilterArg, filterSchema, sortSchema } from '../livesearch/filters.ts';
import { isCustomerGroup, type StoreScope, withCustomerGroup } from '../livesearch/scope.ts';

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

export const phraseArg: z.ZodDefault<z.ZodString> = z
  .string()
  .max(256)
  .default('')
  .describe('Search phrase. Empty string browses (use with category_path or filters).');

export const categoryPathArg: z.ZodOptional<z.ZodString> = z
  .string()
  .regex(/^[A-Za-z0-9_\-/.]{1,256}$/, 'a category URL path such as men/tops')
  .optional()
  .describe('Category URL path (e.g. men/tops), as the storefront uses it. Not a category id.');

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
]);

/** The scope a call runs in: the named (or default) scope with an optional customer group override. */
export function resolveScope(
  ctx: ToolContext,
  input: { scope?: string | undefined; customer_group?: string | undefined },
): StoreScope {
  return withCustomerGroup(ctx.scopes.get(input.scope), input.customer_group);
}
