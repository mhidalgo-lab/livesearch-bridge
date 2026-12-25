// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { queryLiveSearch, type UpstreamMessage } from '../../graphql/client.ts';
import {
  PRODUCT_SEARCH_STOREFRONT,
  PRODUCTS_BY_SKU,
  type ProductSearchItem,
} from '../../livesearch/documents.ts';
import { attributeRows, productRow } from '../../livesearch/normalize.ts';
import { customerGroupHash, describeScope, groupLabel, type StoreScope } from '../../livesearch/scope.ts';
import { itemLink } from '../../livesearch/storefront.ts';
import { ALL_ROWS_STRUCTURED, shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  customerGroupArg,
  customerGroupsArg,
  formatArg,
  resolveGroupScopes,
  resolveScope,
  scopeArg,
  skuArg,
} from '../common.ts';

const input = z.object({
  sku: skuArg,
  scope: scopeArg,
  customer_group: customerGroupArg,
  customer_groups: customerGroupsArg,
  format: formatArg,
});

export const getProduct: ToolDefinition = defineTool({
  name: 'get_product',
  title: 'Get product',
  description:
    "Read the details of one product by SKU as the catalog service holds it for a scope, even when searches do not return it: name, type, price a customer group pays, such as a wholesale buyer (or per group with customer_groups), URL, attributes, images and configurable options. Use diagnose_product_visibility to see whether shoppers can find it, and get_product_variants for a configurable product's variants. Not paged.",
  kind: 'read',
  group: 'catalog',
  // One read; with customer_groups one read per group (at most 3).
  cost: 3,
  inputSchema: input,
  async handler(args, ctx) {
    if (args.customer_groups !== undefined) return compareGroups(ctx, args, args.customer_groups);
    const scope = resolveScope(ctx, args);
    const withView = scope.api !== 'search';
    const { item, warnings } = await readProduct(ctx, scope, args.sku);
    const notes: string[] = [];
    if (item === null) {
      notes.push(
        scope.api === 'optimizer'
          ? 'Not found in this catalog view. The SKU may be wrong (it is matched exactly), not part of the view (its policies filter products out), or not synced to the catalog yet.'
          : withView
            ? 'Not found in this scope. The SKU may be wrong (it is matched exactly), not synced yet, not in this website or store view, its catalog view data may not be exported, or it may be hidden for this customer group. Run diagnose_product_visibility.'
            : 'Not found in this scope. The SKU may be wrong (it is matched exactly), not synced yet, not visible in this store view, or hidden for this customer group. Run diagnose_product_visibility.',
      );
      return shapeResult(ctx, {
        summary: `No product with that SKU in scope "${scope.name}".`,
        notes,
        blocks:
          warnings.length > 0
            ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
            : [],
        structured: { scope: describeScope(scope), found: false, items: [] },
      });
    }
    const row = productRow(item, 1, withView);
    const link = itemLink(scope.storefront, item);
    const view = item.productView ?? undefined;
    const attributes = attributeRows(view);
    const options = (view?.options ?? [])
      .filter((o): o is NonNullable<typeof o> => o !== null)
      .flatMap((o) =>
        (o.values ?? [])
          .filter((v): v is NonNullable<typeof v> => v !== null)
          .map((v) => ({
            option: o.title ?? o.id ?? '',
            optionId: o.id ?? '',
            value: v.title ?? '',
            valueId: v.id ?? '',
          })),
      );
    const images = (view?.images ?? [])
      .filter((i): i is NonNullable<typeof i> => i !== null && typeof i.url === 'string')
      .map((i) => ({
        url: i.url as string,
        label: i.label ?? '',
        roles: (i.roles ?? []).filter(Boolean).join(', '),
      }));
    if (row.viewMissing) {
      notes.push(
        'productView is empty for this SKU: the catalog view data is not indexed for this scope, or the scope (website, store, store view, customer group) does not match what was exported. The fields shown come from product.',
      );
    }
    if (scope.api === 'optimizer') {
      notes.push(
        'Read directly by SKU through the catalog view (and its policies and price book): the fields are from the Commerce Optimizer API and not yet checked against a live service.',
      );
    } else if (withView) {
      notes.push(
        'Read directly by SKU: a product can be found here and still be missing from searches or category pages. Run diagnose_product_visibility to see what shoppers find.',
      );
    }
    if (!withView)
      notes.push(
        'This scope uses the storefront search API: attributes, images and options need the catalog-service API.',
      );
    if (warnings.length > 0)
      notes.push(`Live Search reported ${warnings.length} warning(s); see the warnings block.`);
    const description = view?.shortDescription;
    return shapeResult(ctx, {
      summary: `Product found in scope "${scope.name}" with ${attributes.length} attribute(s), ${options.length} option value(s) and ${images.length} image(s).`,
      notes,
      format: args.format,
      blocks: [
        { source: 'product', rows: [row], columns: ['sku', 'name', 'type', 'price', 'regularPrice', 'url'] },
        {
          source: 'attributes',
          // Attributes with a value first, so that a long list loses its empty ones.
          rows: [
            ...attributes.filter((a) => a['value'] !== ''),
            ...attributes.filter((a) => a['value'] === ''),
          ],
          columns: ['name', 'label', 'value'],
          cutHint: ALL_ROWS_STRUCTURED,
        },
        {
          source: 'options',
          rows: options,
          columns: ['option', 'optionId', 'value', 'valueId'],
          cutHint: ALL_ROWS_STRUCTURED,
        },
        { source: 'images', rows: images, columns: ['url', 'label', 'roles'], cutHint: ALL_ROWS_STRUCTURED },
        ...(typeof description === 'string' ? [{ source: 'short description', text: description }] : []),
        ...(warnings.length > 0
          ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
          : []),
      ],
      structured: {
        scope: describeScope(scope),
        found: true,
        items: [row],
        ...(link === undefined ? {} : { links: { product: link } }),
        attributes,
        options,
        images,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    });
  },
});

/** One read of a SKU in one scope and group: by SKU on Catalog Service, a SKU filter on the storefront API. */
async function readProduct(
  ctx: ToolContext,
  scope: StoreScope,
  sku: string,
): Promise<{ item: ProductSearchItem | null; warnings: readonly UpstreamMessage[] }> {
  if (scope.api !== 'search') {
    // Read by SKU: finds the product even when searches do not return it (spike 6, decision 4).
    const r = await queryLiveSearch(ctx, scope, PRODUCTS_BY_SKU, { skus: [sku] });
    const view = (r.data.products ?? []).find((p) => p?.sku === sku) ?? null;
    return { item: view === null ? null : { productView: view }, warnings: r.warnings };
  }
  const r = await queryLiveSearch(ctx, scope, PRODUCT_SEARCH_STOREFRONT, {
    phrase: '',
    filter: [{ attribute: 'sku', eq: sku }],
    page_size: 1,
    context: { customerGroup: await customerGroupHash(scope.customerGroup) },
  });
  return { item: r.data.productSearch?.items?.[0] ?? null, warnings: r.warnings };
}

/** Price and availability of one SKU for two or three customer groups of one scope: one row per group. */
async function compareGroups(ctx: ToolContext, args: z.infer<typeof input>, groups: readonly string[]) {
  const scopes = await resolveGroupScopes(ctx, args, groups);
  const base = scopes[0] as StoreScope;
  const withView = base.api !== 'search';
  const reads = await Promise.all(
    scopes.map(async (s) => ({
      label: await groupLabel(s, s.customerGroup),
      ...(await readProduct(ctx, s, args.sku)),
    })),
  );
  const rows = reads.map((r) => {
    const row = r.item === null ? undefined : productRow(r.item, 1, withView);
    const stock = r.item?.productView?.inStock;
    return {
      group: r.label,
      available: row === undefined ? 'no' : 'yes',
      ...(typeof stock === 'boolean' ? { inStock: stock ? 'yes' : 'no' } : {}),
      ...(row?.price === undefined ? {} : { price: row.price }),
      ...(row?.regularPrice === undefined ? {} : { regularPrice: row.regularPrice }),
      ...(row?.name === undefined ? {} : { name: row.name }),
    };
  });
  // Product pages are the same URL for every group unless the upstream URL differs: one link per group found.
  const links = reads.flatMap((r, i) => {
    const link = itemLink((scopes[i] as StoreScope).storefront, r.item);
    return link === undefined ? [] : [{ group: r.label, product: link }];
  });
  const found = rows.filter((r) => r.available === 'yes').length;
  const prices = new Set(
    rows.filter((r) => r.available === 'yes').map((r) => `${r.price}|${r.regularPrice}`),
  );
  const notes = [
    found === 0
      ? 'Not found for any of these groups. The SKU may be wrong (it is matched exactly), not synced, or not in this scope. Run diagnose_product_visibility.'
      : found < rows.length
        ? 'Not available for some groups: the product is hidden for them (shared catalog, category permissions or product permissions). Run diagnose_product_visibility with that customer_group.'
        : prices.size > 1
          ? 'The price differs between the groups.'
          : 'The same price for every group.',
    'Read directly by SKU: a product can be found here and still be missing from searches. Prices are the catalog view prices for each group.',
  ];
  const warnings = reads.flatMap((r) => r.warnings);
  if (warnings.length > 0)
    notes.push(`Live Search reported ${warnings.length} warning(s); see the warnings block.`);
  return shapeResult(ctx, {
    summary: `Compared one product across ${rows.length} customer groups in scope "${base.name}": found for ${found}.`,
    notes,
    blocks: [
      {
        source: 'groups',
        rows,
        columns: ['group', 'available', 'inStock', 'price', 'regularPrice', 'name'],
      },
      ...(warnings.length > 0
        ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
        : []),
    ],
    structured: {
      scope: describeScope(base),
      found: found > 0,
      items: rows,
      ...(links.length > 0 ? { links } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  });
}
