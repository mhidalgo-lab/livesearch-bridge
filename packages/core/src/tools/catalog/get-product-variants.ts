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
  // Commerce Optimizer shares the `variants` and `refineProduct` names (ADR-0013, to-verify).
  if (scope.api === 'search') {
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
  const base = productRow(view === null ? null : { productView: view }, 1, true);
  const row = {
    ...base,
    ...(typeof view?.inStock === 'boolean' ? { inStock: view.inStock } : {}),
    ...(typeof view?.addToCartAllowed === 'boolean' ? { addToCartAllowed: view.addToCartAllowed } : {}),
  };
  const attributes = attributeRows(view);
  // Options the selection leaves open: a configurable view lists them; options with a chosen value are done.
  const remainingOptions: Array<Record<string, unknown>> = [];
  const open = new Set<string>();
  for (const o of view?.options ?? []) {
    if (o === null) continue;
    const values = (o.values ?? []).filter((v): v is NonNullable<typeof v> => v !== null);
    if (values.some((v) => typeof v.id === 'string' && optionIds.includes(v.id))) continue;
    open.add(o.id ?? o.title ?? String(open.size));
    for (const v of values)
      remainingOptions.push({
        option: o.title ?? '',
        optionId: o.id ?? '',
        value: v.title ?? '',
        valueId: v.id ?? '',
        ...(typeof v.inStock === 'boolean' ? { inStock: v.inStock } : {}),
      });
  }
  const resolved = view !== null && view.__typename === 'SimpleProductView';
  const sellable =
    resolved && (view?.inStock !== undefined || view?.addToCartAllowed !== undefined)
      ? view?.inStock !== false && view?.addToCartAllowed !== false
      : undefined;
  const notes: string[] = [];
  let summary: string;
  if (view === null) {
    summary = `The selection does not resolve to a product in scope "${scope.name}".`;
    notes.push(
      'Check the option ids with get_product (valueId column): an unknown id, or two values of one option, resolves to nothing.',
    );
  } else if (resolved) {
    summary =
      sellable === undefined
        ? `The selection resolves to one child product in scope "${scope.name}"; stock was not reported.`
        : sellable
          ? `The selection resolves to one sellable child product in scope "${scope.name}".`
          : `The selection resolves to one child product in scope "${scope.name}" that is not sellable (out of stock or not purchasable).`;
  } else if (open.size > 0) {
    summary = `${open.size} option(s) still to choose before the selection resolves to a child in scope "${scope.name}".`;
    notes.push('Pass more option_ids from the remaining options block to narrow it to one child.');
  } else {
    summary = `The selection does not resolve to a single child in scope "${scope.name}".`;
  }
  return shapeResult(ctx, {
    summary,
    notes,
    format,
    blocks: [
      ...(view === null
        ? []
        : [
            {
              source: 'product',
              rows: [row],
              columns: ['sku', 'name', 'type', 'price', 'regularPrice', 'inStock', 'addToCartAllowed', 'url'],
            },
          ]),
      ...(remainingOptions.length > 0
        ? [
            {
              source: 'remaining options',
              rows: remainingOptions,
              columns: ['option', 'optionId', 'value', 'valueId', 'inStock'],
            },
          ]
        : []),
      { source: 'attributes', rows: attributes, columns: ['name', 'label', 'value'] },
      ...(warnings.length > 0
        ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
        : []),
    ],
    structured: {
      scope: describeScope(scope),
      resolved,
      ...(sellable === undefined ? {} : { sellable }),
      remainingOptionCount: open.size,
      remainingOptions,
      items: view === null ? [] : [row],
      attributes,
    },
  });
}

export const getProductVariants: ToolDefinition = defineTool({
  name: 'get_product_variants',
  title: 'Get product variants',
  description:
    'List the variants (child SKUs: sizes, colours) of a configurable product, one row per option combination with SKU and price, optionally narrowed to selected option value ids, or with refine resolve a selection: the options still to choose, or the child with price and stock. Use get_product first to read the option ids. Catalog-service and optimizer scopes only. Paged: pass nextCursor back as cursor.',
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
        args.option_ids.length > 0
          ? 'No variant matches the selection, or the service lists none for this SKU. Call again without option_ids to tell which.'
          : 'The service lists no variants for this SKU in this scope: it is unknown, it is not configurable (a simple product or a bundle), or it has options but no variant published here. get_product shows which.',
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
