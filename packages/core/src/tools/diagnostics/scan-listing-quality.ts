// SPDX-License-Identifier: Apache-2.0
// "What is wrong with this listing?" Reads a few pages of a phrase or category listing as a shopper in a scope and
// customer group would get it, and counts what is broken. A fact the response does not carry is "unknown", never "fine".
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, isLbError } from '../../errors.ts';
import type { SearchClauseInput } from '../../livesearch/documents.ts';
import { toClauses } from '../../livesearch/filters.ts';
import { productRow } from '../../livesearch/normalize.ts';
import { type CommerceScope, describeScope } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  categoryPathArg,
  customerGroupArg,
  formatArg,
  limitArg,
  pagesArg,
  phraseArg,
  resolveCommerceScope,
  scopeArg,
  withCategoryFilter,
} from '../common.ts';
import { probe } from '../probe.ts';
import { runListingScan } from '../search/run.ts';

/** "Near the top" for stock: the first this many positions of the listing. */
export const TOP_POSITIONS = 10;
const MAX_EXAMPLES = 5;

type Kind = 'no_view_data' | 'no_price' | 'out_of_stock_top' | 'no_image' | 'no_url' | 'wrong_context';

interface Finding {
  readonly kind: Kind;
  /** found: at least one product; none: checked and clean; unknown: no product could be checked. */
  status: 'found' | 'none' | 'unknown';
  count: number;
  /** Products the response did not carry this fact for. */
  unchecked: number;
  examples: string[];
}

const KINDS: ReadonlyArray<{ kind: Kind; meaning: string }> = [
  { kind: 'no_view_data', meaning: 'product came back without catalog view data (productView)' },
  { kind: 'no_price', meaning: 'no price for this customer group' },
  { kind: 'out_of_stock_top', meaning: `out of stock within the first ${TOP_POSITIONS} positions` },
  { kind: 'no_image', meaning: 'no image' },
  { kind: 'no_url', meaning: 'no product URL' },
  { kind: 'wrong_context', meaning: 'visibility does not include the listing it appears in' },
];

const usable = (url: string | null | undefined): boolean =>
  typeof url === 'string' && url.trim() !== '' && !/placeholder|no_selection/i.test(url);

const input = z.object({
  phrase: phraseArg,
  category_path: categoryPathArg,
  pages: pagesArg(),
  limit: limitArg(100, 50),
  scope: scopeArg,
  customer_group: customerGroupArg,
  format: formatArg,
});

/** The products of a listing whose visibility leaves `context` out (one request), or undefined when it cannot be asked. */
async function wrongVisibility(
  ctx: ToolContext,
  scope: CommerceScope,
  phrase: string,
  filter: readonly SearchClauseInput[],
  context: 'search' | 'catalog',
): Promise<{ skus: ReadonlySet<string>; complete: boolean } | undefined> {
  const values = [context === 'search' ? 'Catalog' : 'Search', 'Not Visible Individually'];
  try {
    const r = await probe(ctx, scope, phrase, [...filter, { attribute: 'visibility', in: values }], 100);
    return {
      skus: new Set(r.skus.filter((s) => s !== undefined)),
      complete: r.complete && r.total !== undefined && r.total <= r.skus.length,
    };
  } catch (error) {
    if (!isLbError(error) || error.code === ErrorCode.BudgetExhausted) throw error;
    return undefined;
  }
}

export const scanListingQuality: ToolDefinition = defineTool({
  name: 'scan_listing_quality',
  title: 'Scan listing quality',
  description:
    'Scan a search or category listing for quality problems: products without catalog view data, without a price for the customer group, out of stock near the top, without an image or URL, or visible in the wrong context. Returns findings with counts and example SKUs; facts the API does not return are reported as unknown. Use diagnose_product_visibility for one SKU and search_products to read the products themselves. Reads up to 5 pages in one call. Not paged. Cold call: up to 7 Live Search requests.',
  kind: 'read',
  group: 'diagnostics',
  // Up to 5 pages and one visibility probe, plus the category tree when cold.
  cost: 7,
  task: true,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveCommerceScope(ctx, args, 'scan_listing_quality');
    const category = await withCategoryFilter(ctx, scope, args.category_path, []);
    const size = Math.min(args.limit, ctx.limits.maxRows);
    const withView = scope.api === 'catalog-service';
    const context: 'search' | 'catalog' = args.phrase.trim() === '' ? 'catalog' : 'search';
    const filter = toClauses(category.filters);
    const scannedSkus: Array<string | undefined> = [];

    const findings = new Map<Kind, Finding>(
      KINDS.map(({ kind }) => [kind, { kind, status: 'none', count: 0, unchecked: 0, examples: [] }]),
    );
    const hit = (kind: Kind, sku: string | undefined) => {
      const f = findings.get(kind) as Finding;
      f.count++;
      if (sku !== undefined && f.examples.length < MAX_EXAMPLES) f.examples.push(sku);
    };
    const skipped = (kind: Kind) => {
      (findings.get(kind) as Finding).unchecked++;
    };

    let scanned = 0;
    let pagesRead = 0;
    let total: number | undefined;
    let unread = 0;
    const warnings: unknown[] = [];
    for (let page = 1; page <= args.pages; page++) {
      const { data, warnings: w } = await runListingScan(ctx, scope, {
        phrase: args.phrase,
        filter,
        current_page: page,
        page_size: size,
      });
      pagesRead++;
      warnings.push(...w);
      const result = data.productSearch;
      if (typeof result?.total_count === 'number') total = result.total_count;
      const items = result?.items ?? [];
      for (const [i, item] of items.entries()) {
        if (item === null) {
          unread++;
          continue;
        }
        scanned++;
        const position = (page - 1) * size + i + 1;
        const row = productRow(item, position, withView);
        const view = item.productView ?? undefined;
        const sku = row.sku;
        scannedSkus.push(sku);

        if (!withView) skipped('no_view_data');
        else if (row.viewMissing === true) hit('no_view_data', sku);

        if (row.price === undefined) hit('no_price', sku);

        if (view?.inStock === undefined || view.inStock === null) skipped('out_of_stock_top');
        else if (view.inStock === false && position <= TOP_POSITIONS) hit('out_of_stock_top', sku);

        const hasImage = usable(item.product?.image?.url) || (view?.images ?? []).some((x) => usable(x?.url));
        if (!hasImage) hit('no_image', sku);

        if (!usable(view?.url ?? item.product?.canonical_url)) hit('no_url', sku);
      }
      const totalPages = result?.page_info?.total_pages;
      if (items.length === 0 || (typeof totalPages === 'number' && page >= totalPages)) break;
    }

    // The service does not return a product's visibility, but it filters on it: ask for the listing's products whose
    // visibility leaves this context out, and look for the scanned ones among them.
    if (scanned > 0) {
      const wrong = await wrongVisibility(ctx, scope, args.phrase, filter, context);
      for (const sku of scannedSkus) {
        if (sku !== undefined && wrong?.skus.has(sku)) hit('wrong_context', sku);
        else if (wrong === undefined || sku === undefined || !wrong.complete) skipped('wrong_context');
      }
    }

    for (const f of findings.values()) {
      if (f.count > 0) f.status = 'found';
      else if (scanned > 0 && f.unchecked === scanned) f.status = 'unknown';
    }
    const all = [...findings.values()];
    const found = all.filter((f) => f.status === 'found').length;
    const unknown = all.filter((f) => f.status === 'unknown').length;

    const notes = [...category.notes];
    if (unread > 0) {
      notes.push(`${unread} product(s) came back empty, so they were not checked.`);
    }
    if (scanned === 0) {
      notes.push(
        'No products came back, so nothing was checked. Use search_products to see the listing itself.',
      );
    }
    if (total !== undefined && scanned < total) {
      notes.push(
        `Only the first ${scanned} of ${total} product(s) were scanned; raise pages or limit to read more.`,
      );
    }
    if (!withView) {
      notes.push(
        'This scope uses the Live Search storefront endpoint, which returns no productView: catalog view data and stock are reported as unknown. Price, image and URL come from the product record.',
      );
    }
    for (const f of all) {
      if (f.status === 'none' && f.unchecked > 0) {
        notes.push(
          `${f.kind}: ${f.unchecked} of ${scanned} product(s) could not be checked for this, so "none" covers only the rest.`,
        );
      }
    }
    if (warnings.length > 0)
      notes.push(`Live Search reported ${warnings.length} warning(s); see the warnings block.`);
    notes.push(
      'Use diagnose_product_visibility on a single SKU to see why it is hidden, out of stock or unpriced. Image and URL are read from the response; a placeholder image counts as no image.',
    );

    const rows = all.map((f) => ({
      kind: f.kind,
      status: f.status,
      count: f.count,
      unchecked: f.unchecked,
      examples: f.examples.join(', '),
      meaning: KINDS.find((k) => k.kind === f.kind)?.meaning ?? '',
    }));
    return shapeResult(ctx, {
      summary: `Scanned ${scanned} product(s) over ${pagesRead} page(s) in scope "${scope.name}", customer group ${scope.customerGroup}: ${found} kind(s) of problem found, ${unknown} could not be checked.`,
      notes,
      blocks: [
        ...category.blocks,
        {
          source: 'findings',
          rows,
          columns: ['kind', 'status', 'count', 'unchecked', 'examples', 'meaning'],
        },
        ...(warnings.length > 0
          ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
          : []),
      ],
      format: args.format,
      structured: {
        scope: describeScope(scope),
        scanned,
        pagesRead,
        ...(total === undefined ? {} : { totalCount: total }),
        ...category.structured,
        topPositions: TOP_POSITIONS,
        findings: all,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    });
  },
});
