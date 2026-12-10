// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { queryLiveSearch, type UpstreamMessage } from '../../graphql/client.ts';
import {
  PRODUCT_SEARCH_STOREFRONT,
  PRODUCTS_BY_SKU,
  type ProductSearchItem,
} from '../../livesearch/documents.ts';
import { attributeRows, productRow } from '../../livesearch/normalize.ts';
import { customerGroupHash, describeScope } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { customerGroupArg, formatArg, resolveScope, scopeArg, skuArg } from '../common.ts';

const input = z.object({
  sku: skuArg,
  scope: scopeArg,
  customer_group: customerGroupArg,
  format: formatArg,
});

export const getProduct: ToolDefinition = defineTool({
  name: 'get_product',
  title: 'Get product',
  description:
    "Read the details of one product by SKU as the catalog service holds it for a scope, even when searches do not return it: name, type, price for the customer group, URL, attributes, images and configurable options. Use diagnose_product_visibility to see whether shoppers can find it, and get_product_variants for a configurable product's variants. Not paged.",
  kind: 'read',
  group: 'catalog',
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const withView = scope.api === 'catalog-service';
    let item: ProductSearchItem | null;
    let warnings: readonly UpstreamMessage[];
    if (withView) {
      // Read by SKU: finds the product even when searches do not return it (spike 6, decision 4).
      const r = await queryLiveSearch(ctx, scope, PRODUCTS_BY_SKU, { skus: [args.sku] });
      const view = (r.data.products ?? []).find((p) => p?.sku === args.sku) ?? null;
      item = view === null ? null : { productView: view };
      warnings = r.warnings;
    } else {
      const r = await queryLiveSearch(ctx, scope, PRODUCT_SEARCH_STOREFRONT, {
        phrase: '',
        filter: [{ attribute: 'sku', eq: args.sku }],
        page_size: 1,
        context: { customerGroup: await customerGroupHash(scope.customerGroup) },
      });
      item = r.data.productSearch?.items?.[0] ?? null;
      warnings = r.warnings;
    }
    const notes: string[] = [];
    if (item === null) {
      notes.push(
        withView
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
    if (withView) {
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
        { source: 'attributes', rows: attributes, columns: ['name', 'label', 'value'] },
        { source: 'options', rows: options, columns: ['option', 'optionId', 'value', 'valueId'] },
        { source: 'images', rows: images, columns: ['url', 'label', 'roles'] },
        ...(typeof description === 'string' ? [{ source: 'short description', text: description }] : []),
        ...(warnings.length > 0
          ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
          : []),
      ],
      structured: {
        scope: describeScope(scope),
        found: true,
        items: [row],
        attributes,
        options,
        images,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    });
  },
});
