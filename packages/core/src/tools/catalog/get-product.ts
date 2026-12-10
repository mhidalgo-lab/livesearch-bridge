// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { queryLiveSearch } from '../../graphql/client.ts';
import { PRODUCT_DETAIL, PRODUCT_SEARCH_STOREFRONT } from '../../livesearch/documents.ts';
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
    "Read the details of one product by SKU as the search service holds it for a scope: name, type, price for the customer group, URL, attributes, images and configurable options. Use diagnose_product_visibility when the product does not appear in a search, and get_product_variants for a configurable product's variants. Not paged.",
  kind: 'read',
  group: 'catalog',
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const doc = scope.api === 'catalog-service' ? PRODUCT_DETAIL : PRODUCT_SEARCH_STOREFRONT;
    const { data, warnings } = await queryLiveSearch(ctx, scope, doc, {
      phrase: '',
      filter: [{ attribute: 'sku', eq: args.sku }],
      page_size: 1,
      context: { customerGroup: await customerGroupHash(scope.customerGroup) },
    });
    const item = data.productSearch?.items?.[0] ?? null;
    const notes: string[] = [];
    if (item === null) {
      notes.push(
        'Not found in this scope. The SKU may be wrong (it is matched exactly), not synced yet, not visible in this store view, or hidden for this customer group. Run diagnose_product_visibility.',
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
    const withView = scope.api === 'catalog-service';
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
