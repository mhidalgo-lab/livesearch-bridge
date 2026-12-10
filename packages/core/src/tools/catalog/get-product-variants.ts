// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, LbError } from '../../errors.ts';
import { queryLiveSearch } from '../../graphql/client.ts';
import { REFINE_PRODUCT, VARIANTS } from '../../livesearch/documents.ts';
import { attributeRows, productRow } from '../../livesearch/normalize.ts';
import { describeScope, type StoreScope, scopeFingerprint } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { bindingHash, decodeCursor, encodeCursor } from '../../paging.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { cursorArg, formatArg, limitArg, resolveScope, scopeArg, skuArg } from '../common.ts';

const input = z.object({
  sku: skuArg,
  option_ids: z
    .array(z.string().min(1).max(256))
    .max(10)
    .default([])
    .describe('Option value ids (from get_product options) to narrow the variants to a selection.'),
  refine: z
    .boolean()
    .default(false)
    .describe(
      'Return the single product view that the selected option_ids resolve to, instead of the variant list.',
    ),
  scope: scopeArg,
  limit: limitArg(100, 25),
  cursor: cursorArg,
  format: formatArg,
});

function requireCatalogService(scope: StoreScope): void {
  if (scope.api !== 'catalog-service') {
    throw new LbError(ErrorCode.InputInvalid, 'Variants are served by the catalog-service API only.', {
      hint: `Scope "${scope.name}" uses the storefront search API. Configure a scope with LB_API=catalog-service.`,
    });
  }
}

async function refine(
  ctx: ToolContext,
  scope: StoreScope,
  sku: string,
  optionIds: string[],
  format: 'auto' | 'table' | 'csv' | 'json',
) {
  if (optionIds.length === 0) {
    throw new LbError(ErrorCode.InputInvalid, 'refine needs at least one option id.', {
      hint: 'Take option value ids from get_product (options block, valueId column).',
    });
  }
  const { data, warnings } = await queryLiveSearch(ctx, scope, REFINE_PRODUCT, { sku, optionIds });
  const view = data.refineProduct ?? null;
  const row = productRow(view === null ? null : { productView: view }, 1, true);
  const attributes = attributeRows(view);
  return shapeResult(ctx, {
    summary:
      view === null
        ? `The selection does not resolve to a product in scope "${scope.name}".`
        : `The selection resolves to one product view in scope "${scope.name}".`,
    format,
    blocks: [
      ...(view === null
        ? []
        : [
            {
              source: 'product',
              rows: [row],
              columns: ['sku', 'name', 'type', 'price', 'regularPrice', 'url'],
            },
          ]),
      { source: 'attributes', rows: attributes, columns: ['name', 'label', 'value'] },
      ...(warnings.length > 0
        ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
        : []),
    ],
    structured: { scope: describeScope(scope), items: view === null ? [] : [row], attributes },
  });
}

export const getProductVariants: ToolDefinition = defineTool({
  name: 'get_product_variants',
  title: 'Get product variants',
  description:
    'List the variants (child SKUs: sizes, colours) of a configurable product, one row per option combination with SKU and price,, optionally narrowed to selected option value ids, or with refine resolve a selection to its product. Use get_product first to read the option ids. Catalog-service scopes only. Paged: pass nextCursor back as cursor.',
  kind: 'read',
  group: 'catalog',
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    requireCatalogService(scope);
    if (args.refine) return refine(ctx, scope, args.sku, args.option_ids, args.format);
    const binding = bindingHash({
      tool: 'get_product_variants',
      scope: scopeFingerprint(scope),
      sku: args.sku,
      options: args.option_ids,
    });
    const paging = args.cursor === undefined ? undefined : decodeCursor(args.cursor, binding);
    const size = paging?.size ?? args.limit;
    const { data, warnings } = await queryLiveSearch(ctx, scope, VARIANTS, {
      sku: args.sku,
      ...(args.option_ids.length > 0 ? { optionIds: args.option_ids } : {}),
      pageSize: size,
      ...(typeof paging?.page === 'string' ? { cursor: paging.page } : {}),
    });
    const rows = (data.variants?.variants ?? [])
      .filter((v): v is NonNullable<typeof v> => v !== null)
      .map((v, i) => ({
        ...productRow({ productView: v.product ?? null }, i + 1, true),
        selections: (v.selections ?? []).filter(Boolean).join(', '),
      }));
    const upstreamCursor = data.variants?.cursor;
    const nextCursor =
      typeof upstreamCursor === 'string' && upstreamCursor !== '' && rows.length >= size
        ? encodeCursor(upstreamCursor, size, binding)
        : undefined;
    const notes: string[] = [];
    if (rows.length === 0)
      notes.push(
        'No variants: the SKU is not a configurable product in this scope, or no variant matches the selection.',
      );
    return shapeResult(ctx, {
      summary: `${rows.length} variant(s) in scope "${scope.name}"${nextCursor ? '; more available' : ''}.`,
      notes,
      format: args.format,
      blocks: [
        { source: 'variants', rows, columns: ['sku', 'name', 'price', 'regularPrice', 'selections'] },
        ...(warnings.length > 0
          ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
          : []),
      ],
      structured: { scope: describeScope(scope), items: rows, ...(nextCursor ? { nextCursor } : {}) },
    });
  },
});
