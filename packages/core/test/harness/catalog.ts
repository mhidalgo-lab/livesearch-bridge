// SPDX-License-Identifier: Apache-2.0
// A synthetic outdoor-gear catalog for tests, the smoke script and the docs. Every name and value is invented.

export interface FakeProduct {
  readonly sku: string;
  readonly name: string;
  readonly type: 'simple' | 'configurable';
  readonly description: string;
  readonly visibility: 'Catalog' | 'Search' | 'Catalog, Search' | 'Not Visible Individually';
  readonly inStock: boolean;
  readonly categories: readonly string[];
  /** Price per customer group id; a group without an entry uses "0". */
  readonly prices: Readonly<Record<string, number>>;
  readonly attributes: Readonly<Record<string, string>>;
  /** Customer group ids allowed to see the product; undefined = everyone. */
  readonly groups?: readonly string[];
  /** Simulates catalog view data missing for this product (productView null with a valueCompletion warning). */
  readonly viewMissing?: boolean;
  readonly options?: ReadonlyArray<{
    id: string;
    title: string;
    values: ReadonlyArray<{ id: string; title: string; sku: string }>;
  }>;
}

export const FAKE_ENVIRONMENT_ID = 'lb-test-0000-env';
export const FAKE_API_KEY = 'lb-test-public-api-key-0001';
export const FAKE_STORE = { websiteCode: 'base', storeCode: 'main_website_store', storeViewCode: 'default' };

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
