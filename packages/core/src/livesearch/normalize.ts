// SPDX-License-Identifier: Apache-2.0
// Upstream shapes to flat rows. No `null` in our output: absent values are omitted (ADR-0008). Missing data is
// never turned into a zero or a confident claim.
import type {
  Aggregation,
  Money,
  ProductInterfaceData,
  ProductSearchItem,
  ProductViewData,
  ViewPrice,
} from './documents.ts';

export interface ProductRow {
  readonly position: number;
  readonly sku?: string;
  readonly name?: string;
  readonly type?: string;
  readonly price?: string;
  readonly regularPrice?: string;
  readonly url?: string;
  readonly matched?: string;
  /** True when the item came back with `productView` empty (Catalog Service only). */
  readonly viewMissing?: boolean;
}

const money = (m: Money | null | undefined): string | undefined =>
  typeof m?.value === 'number' ? `${m.value}${m.currency ? ` ${m.currency}` : ''}` : undefined;

const viewMoney = (p: ViewPrice | null | undefined, which: 'final' | 'regular'): string | undefined =>
  money(p?.[which]?.amount);

function range(min: string | undefined, max: string | undefined): string | undefined {
  if (min === undefined) return max;
  if (max === undefined || max === min) return min;
  return `${min} – ${max}`;
}

function prices(view: ProductViewData | null | undefined, product: ProductInterfaceData | null | undefined) {
  if (view?.price)
    return { price: viewMoney(view.price, 'final'), regular: viewMoney(view.price, 'regular') };
  if (view?.priceRange) {
    return {
      price: range(viewMoney(view.priceRange.minimum, 'final'), viewMoney(view.priceRange.maximum, 'final')),
      regular: range(
        viewMoney(view.priceRange.minimum, 'regular'),
        viewMoney(view.priceRange.maximum, 'regular'),
      ),
    };
  }
  const pr = product?.price_range;
  return {
    price: range(money(pr?.minimum_price?.final_price), money(pr?.maximum_price?.final_price)),
    regular: range(money(pr?.minimum_price?.regular_price), money(pr?.maximum_price?.regular_price)),
  };
}

const compact = <T extends Record<string, unknown>>(obj: T): T =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '')) as T;

export function productRow(item: ProductSearchItem | null, position: number, withView: boolean): ProductRow {
  const product = item?.product ?? undefined;
  const view = item?.productView ?? undefined;
  const { price, regular } = prices(view, product);
  const matched = (item?.highlights ?? [])
    .filter((h): h is NonNullable<typeof h> => h !== null && typeof h.attribute === 'string')
    .map((h) => h.attribute as string);
  return compact({
    position,
    sku: view?.sku ?? product?.sku ?? undefined,
    name: view?.name ?? product?.name ?? undefined,
    type: (view?.__typename ?? product?.__typename)?.replace(/ProductView$|Product$/, '') || undefined,
    price,
    regularPrice: regular !== price ? regular : undefined,
    url: view?.url ?? product?.canonical_url ?? undefined,
    matched: matched.length ? [...new Set(matched)].join(', ') : undefined,
    viewMissing: withView && item !== null && view === undefined ? true : undefined,
  }) as ProductRow;
}

export interface FacetRow {
  readonly facet: string;
  readonly attribute: string;
  readonly value: string;
  readonly count?: number;
  /** Category buckets only: `value` is the URL path, which several categories can share. */
  readonly name?: string;
  readonly id?: string;
}

const MAX_BUCKETS_PER_FACET = 50;

export function facetRows(facets: readonly (Aggregation | null)[] | null | undefined): {
  rows: FacetRow[];
  bucketsCut: number;
} {
  const rows: FacetRow[] = [];
  let bucketsCut = 0;
  for (const f of facets ?? []) {
    if (!f) continue;
    const buckets = (f.buckets ?? []).filter((b): b is NonNullable<typeof b> => b !== null);
    bucketsCut += Math.max(0, buckets.length - MAX_BUCKETS_PER_FACET);
    for (const b of buckets.slice(0, MAX_BUCKETS_PER_FACET)) {
      let value: string;
      if (b.__typename === 'RangeBucket') value = `${b.from ?? ''}–${b.to ?? ''}`;
      else if (b.__typename === 'StatsBucket') value = `min ${b.min ?? '?'}, max ${b.max ?? '?'}`;
      else value = b.title ?? b.name ?? b.id ?? '';
      rows.push(
        compact({
          facet: f.title ?? f.attribute ?? '',
          attribute: f.attribute ?? '',
          value,
          count: typeof b.count === 'number' ? b.count : undefined,
          ...(b.__typename === 'CategoryView' ? { name: b.name ?? undefined, id: b.id ?? undefined } : {}),
        }) as FacetRow,
      );
    }
  }
  return { rows, bucketsCut };
}

/** Columns of a facet table: the category name and id only when a category bucket is there. */
export const facetColumns = (rows: readonly FacetRow[]): string[] => [
  'facet',
  'attribute',
  'value',
  'count',
  ...(rows.some((r) => r.id !== undefined) ? ['name', 'id'] : []),
];

/** Says that rows with the same path are different categories, when there are any. */
export function sharedPathNotes(rows: readonly FacetRow[]): string[] {
  const paths = rows.filter((r) => r.id !== undefined).map((r) => `${r.attribute}\n${r.value}`);
  return new Set(paths).size === paths.length
    ? []
    : [
        'Some category buckets have the same path: they are different categories (see id). A filter on the path matches the products of all of them; filter on categoryIds for one.',
      ];
}

/** Attributes of a product view as `name`, `label`, `value` rows (values flattened to text). */
export function attributeRows(view: ProductViewData | null | undefined): Array<Record<string, string>> {
  return (view?.attributes ?? [])
    .filter((a): a is NonNullable<typeof a> => a !== null && typeof a.name === 'string')
    .map((a) => ({
      name: a.name as string,
      label: a.label ?? '',
      value: typeof a.value === 'string' ? a.value : JSON.stringify(a.value ?? ''),
    }));
}
