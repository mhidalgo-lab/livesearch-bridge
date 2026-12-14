// SPDX-License-Identifier: Apache-2.0
// A synthetic outdoor-gear catalog for tests, the smoke script and the docs. Every name and value is invented.

export interface FakeProduct {
  readonly sku: string;
  readonly name: string;
  readonly type: 'simple' | 'configurable';
  readonly description: string;
  readonly visibility: 'Catalog' | 'Search' | 'Catalog, Search' | 'Not Visible Individually';
  readonly inStock: boolean;
  /** URL key; default: the lower-case SKU. */
  readonly urlKey?: string;
  readonly categories: readonly string[];
  /** Price per customer group id; a group without an entry uses "0". */
  readonly prices: Readonly<Record<string, number>>;
  readonly attributes: Readonly<Record<string, string>>;
  /** Customer group ids allowed to see the product; undefined = everyone. */
  readonly groups?: readonly string[];
  /** Simulates catalog view data missing for this product (productView null with a valueCompletion warning). */
  readonly viewMissing?: boolean;
  /** Simulates a product without any image or without a URL (listing quality scans). */
  readonly noImage?: boolean;
  readonly noUrl?: boolean;
  readonly options?: ReadonlyArray<{
    id: string;
    title: string;
    values: ReadonlyArray<{ id: string; title: string; sku: string }>;
  }>;
}

export const FAKE_ENVIRONMENT_ID = 'lb-test-0000-env';
/** Commerce Optimizer mode: the tenant in the URL path and two catalog views (everything, and only lighting). */
export const FAKE_TENANT_ID = 'lb-tenant-01';
export const FAKE_VIEW_ID = 'lb-view-all';
export const FAKE_VIEW_LIGHTING_ID = 'lb-view-lighting';
export const FAKE_API_KEY = 'lb-test-public-api-key-0001';
export const FAKE_STORE = { websiteCode: 'base', storeCode: 'main_website_store', storeViewCode: 'default' };

const lamp = (sku: string, name: string, extra: Partial<FakeProduct> = {}): FakeProduct => ({
  sku,
  name,
  type: 'simple',
  description: 'Battery lamp.',
  visibility: 'Catalog, Search',
  inStock: true,
  categories: ['camping/lighting'],
  prices: { '0': 25 },
  attributes: { color: 'Yellow', material: 'Plastic' },
  ...extra,
});

/** The lighting category: one healthy product and one seeded with each listing defect (scan_listing_quality). */
const LIGHTING: readonly FakeProduct[] = [
  lamp('GLOW-OK', 'Glow Basic Lamp'),
  lamp('GLOW-OOS', 'Glow Dusk Lamp', { inStock: false }),
  lamp('GLOW-NOPRICE', 'Glow Ember Lamp', { prices: {} }),
  lamp('GLOW-NOIMG', 'Glow Moon Lamp', { noImage: true }),
  lamp('GLOW-NOURL', 'Glow Star Lamp', { noUrl: true }),
  lamp('GLOW-SEARCHONLY', 'Glow Spark Lamp', { visibility: 'Search' }),
  lamp('GLOW-NOVIEW', 'Glow Flare Lamp', { viewMissing: true }),
];

export const CATALOG: readonly FakeProduct[] = [
  {
    sku: 'TENT-2P',
    name: 'Ridge 2-Person Tent',
    type: 'simple',
    description: '<p>A light <b>two-person</b> tent for three seasons.</p>',
    visibility: 'Catalog, Search',
    inStock: true,
    categories: ['camping', 'camping/tents'],
    prices: { '0': 249, '2': 199 },
    attributes: { color: 'Green', material: 'Nylon' },
  },
  {
    sku: 'TENT-4P',
    name: 'Basecamp 4-Person Tent',
    type: 'simple',
    description: 'Roomy family tent.',
    visibility: 'Catalog, Search',
    inStock: false,
    categories: ['camping', 'camping/tents'],
    prices: { '0': 429 },
    attributes: { color: 'Orange', material: 'Polyester' },
  },
  {
    sku: 'BAG-20',
    name: 'Summit 20 Sleeping Bag',
    type: 'simple',
    description: 'Down sleeping bag rated to 20F.',
    visibility: 'Search',
    inStock: true,
    categories: ['camping', 'camping/sleeping-bags'],
    prices: { '0': 189 },
    attributes: { color: 'Blue', material: 'Down' },
  },
  {
    sku: 'JKT-RAIN',
    name: 'Trail Rain Jacket',
    type: 'configurable',
    description: 'Waterproof shell jacket.',
    visibility: 'Catalog, Search',
    inStock: true,
    categories: ['apparel', 'apparel/jackets'],
    prices: { '0': 129, '2': 99 },
    attributes: { color: 'Red', material: 'Nylon' },
    options: [
      {
        id: 'size',
        title: 'Size',
        values: [
          { id: 'opt-size-m', title: 'M', sku: 'JKT-RAIN-M' },
          { id: 'opt-size-l', title: 'L', sku: 'JKT-RAIN-L' },
        ],
      },
      {
        id: 'color',
        title: 'Colour',
        values: [
          { id: 'opt-color-red', title: 'Red', sku: 'JKT-RAIN-RED' },
          { id: 'opt-color-blue', title: 'Blue', sku: 'JKT-RAIN-BLUE' },
        ],
      },
    ],
  },
  {
    sku: 'STOVE-PRO',
    name: 'Pro Backpacking Stove',
    type: 'simple',
    description: 'Wholesale-only stove.',
    visibility: 'Catalog, Search',
    inStock: true,
    categories: ['camping', 'camping/cooking'],
    prices: { '2': 59 },
    attributes: { color: 'Silver', material: 'Titanium' },
    groups: ['2'],
  },
  {
    sku: 'LAMP-OLD',
    name: 'Classic Lantern',
    type: 'simple',
    description: 'Legacy lantern.',
    visibility: 'Not Visible Individually',
    inStock: true,
    categories: ['camping'],
    prices: { '0': 35 },
    attributes: { color: 'Black', material: 'Steel' },
  },
  {
    sku: 'MUG-STEEL',
    name: 'Camp Mug',
    type: 'simple',
    description: 'Steel mug.',
    visibility: 'Catalog, Search',
    inStock: true,
    categories: ['camping', 'camping/cooking'],
    prices: { '0': 15 },
    attributes: { color: 'Silver', material: 'Steel' },
    viewMissing: true,
  },
  ...LIGHTING,
];

export interface FakeAttribute {
  readonly attribute: string;
  readonly label: string;
  readonly numeric: boolean;
}

export const FILTERABLE: readonly FakeAttribute[] = [
  { attribute: 'color', label: 'Color', numeric: false },
  { attribute: 'material', label: 'Material', numeric: false },
  { attribute: 'price', label: 'Price', numeric: true },
];

export const SORTABLE: readonly FakeAttribute[] = [
  { attribute: 'name', label: 'Product Name', numeric: false },
  { attribute: 'price', label: 'Price', numeric: true },
];

/** A category of the synthetic store, as `categories` returns it. */
export interface FakeCategory {
  readonly id: string;
  readonly name: string;
  /** URL path, as `categoryPath` filters use it; the root has none. */
  readonly urlPath: string | null;
  readonly level: number;
  readonly parentId: string;
  readonly position: number;
  /** Customer group ids allowed to see the category (category permissions); undefined = everyone. */
  readonly groups?: readonly string[];
}

const cat = (
  id: string,
  name: string,
  urlPath: string | null,
  parentId: string,
  position: number,
  groups?: readonly string[],
): FakeCategory => ({
  id,
  name,
  urlPath,
  level: urlPath === null ? 1 : urlPath.split('/').length + 1,
  parentId,
  position,
  ...(groups ? { groups } : {}),
});

/** Two "Jackets" categories make name resolution ambiguous; "Trade Deals" is visible to customer group 2 only. */
export const CATEGORIES: readonly FakeCategory[] = [
  cat('2', 'Default Category', null, '1', 1),
  cat('10', 'Camping', 'camping', '2', 1),
  cat('11', 'Tents', 'camping/tents', '10', 1),
  cat('12', 'Sleeping Bags', 'camping/sleeping-bags', '10', 2),
  cat('13', 'Camp Kitchen', 'camping/cooking', '10', 3),
  cat('14', 'Lighting', 'camping/lighting', '10', 4),
  cat('20', 'Apparel', 'apparel', '2', 2),
  cat('21', 'Jackets', 'apparel/jackets', '20', 1),
  cat('30', 'Kids', 'kids', '2', 3),
  cat('31', 'Jackets', 'kids/jackets', '30', 1),
  cat('40', 'Trade Deals', 'trade-deals', '2', 4, ['2']),
];

/** A tree of about `count` categories (ten children per node) for size tests. */
export function largeCategoryTree(count: number): FakeCategory[] {
  const out: FakeCategory[] = [cat('2', 'Default Category', null, '1', 1)];
  const queue: FakeCategory[] = [out[0] as FakeCategory];
  let next = 100;
  while (out.length < count) {
    const parent = queue.shift() as FakeCategory;
    for (let i = 1; i <= 10 && out.length < count; i++) {
      const key = `c${next}`;
      const path = parent.urlPath === null ? key : `${parent.urlPath}/${key}`;
      const child = cat(String(next++), `Category ${key}`, path, parent.id, i);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}
