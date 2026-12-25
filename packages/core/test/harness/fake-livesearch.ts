// SPDX-License-Identifier: Apache-2.0
// An in-memory stand-in for the Live Search and Catalog Service GraphQL endpoints. It answers the documents this
// server sends (by operation name) over the synthetic catalog, with the behaviours the tools rely on: scope headers,
// customer-group hashing, visibility, stock, category paths, facets, paging, and productView gaps reported through
// `extensions.valueCompletion`. It is not a GraphQL implementation: it checks the operation name and variables only.

import {
  CATALOG,
  CATEGORIES,
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FAKE_TENANT_ID,
  FAKE_VIEW_ID,
  FAKE_VIEW_LIGHTING_ID,
  type FakeCategory,
  type FakeProduct,
  FILTERABLE,
  SORTABLE,
} from './catalog.ts';
import { FakeAdmin, type FakeAdminOptions } from './fake-admin.ts';

interface Clause {
  attribute: string;
  eq?: string;
  in?: string[];
  range?: { from?: number; to?: number };
}

export interface RecordedRequest {
  readonly url: string;
  readonly operationName: string;
  readonly variables: Record<string, unknown>;
  readonly headers: Record<string, string>;
}

export interface FakeOptions {
  readonly catalog?: readonly FakeProduct[];
  /** Respond with this HTTP status to every request (for error tests). */
  readonly status?: number;
  /** Respond with this many 503s before answering normally. */
  readonly failFirst?: number;
  readonly retryAfter?: string;
  /** Text injected into every product name and description (hostile-upstream tests). */
  readonly poison?: string;
  /** The category tree `categories` returns; default: the synthetic store's. */
  readonly categories?: readonly FakeCategory[];
  /** Attributes the search returns a facet for, in order; default: color and material (price is always there). */
  readonly facetAttributes?: readonly string[];
  /** Facets added as they are after the others, e.g. category buckets. */
  readonly extraFacets?: readonly unknown[];
  /** Options of the admin side (`/search-admin/graphql`, ADR-0020). */
  readonly admin?: FakeAdminOptions;
}

async function sha1(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

const GROUP_IDS = ['0', '1', '2', '3'];

const FAKES = new WeakMap<object, FakeLiveSearch>();

export class FakeLiveSearch {
  /** The fake that owns a `fetch` it handed out, if any. */
  static owning(fetch: unknown): FakeLiveSearch | undefined {
    return typeof fetch === 'function' ? FAKES.get(fetch) : undefined;
  }

  readonly requests: RecordedRequest[] = [];
  /** The admin API: requests to its path go here, not to `requests`. */
  readonly admin: FakeAdmin;
  readonly #opts: FakeOptions;
  #failures = 0;

  constructor(options: FakeOptions = {}) {
    this.#opts = options;
    this.admin = new FakeAdmin(options.admin);
    FAKES.set(this.fetch, this);
  }

  get catalog(): readonly FakeProduct[] {
    const base = this.#opts.catalog ?? CATALOG;
    const poison = this.#opts.poison;
    if (poison === undefined) return base;
    return base.map((p) => ({
      ...p,
      name: `${p.name} ${poison}`,
      description: `${p.description} ${poison}`,
      urlKey: `${p.sku.toLowerCase()}-${poison}`,
    }));
  }

  /** A `fetch` implementation. */
  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (FakeAdmin.handles(url)) return this.admin.handle(url, init);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = JSON.parse(String(init.body ?? '{}')) as {
      operationName?: string;
      variables?: Record<string, unknown>;
    };
    this.requests.push({
      url,
      operationName: body.operationName ?? '',
      variables: body.variables ?? {},
      headers,
    });
    if (this.#opts.status !== undefined)
      return json({ errors: [{ message: 'forced status' }] }, this.#opts.status);
    if ((this.#opts.failFirst ?? 0) > this.#failures) {
      this.#failures++;
      return new Response('unavailable', {
        status: 503,
        headers: this.#opts.retryAfter ? { 'retry-after': this.#opts.retryAfter } : {},
      });
    }
    if (headers['ac-view-id'] !== undefined) return this.#optimizer(url, headers, body);
    if (headers['magento-environment-id'] !== FAKE_ENVIRONMENT_ID)
      return json({ message: 'Unauthorized' }, 401);
    if (headers['x-api-key'] !== undefined && headers['x-api-key'] !== FAKE_API_KEY)
      return json({ message: 'Forbidden' }, 403);
    const storeMatches =
      headers['magento-website-code'] === FAKE_STORE.websiteCode &&
      headers['magento-store-code'] === FAKE_STORE.storeCode &&
      headers['magento-store-view-code'] === FAKE_STORE.storeViewCode;
    const group = await this.#group(headers['magento-customer-group'] ?? '');
    const vars = body.variables ?? {};
    switch (body.operationName) {
      case 'LbAttributeMetadata':
        return json({ data: { attributeMetadata: { filterableInSearch: FILTERABLE, sortable: SORTABLE } } });
      case 'LbProductSearch':
      case 'LbProductSearchStorefront':
      case 'LbProductProbe':
      case 'LbListingScan':
      case 'LbListingScanStorefront':
        return json(this.#search(body.operationName, vars, storeMatches ? group : undefined));
      case 'LbSearchSuggestions':
      case 'LbSearchSuggestionsStorefront':
      case 'LbCheckSearchQuery':
        return json(this.#suggestions(body.operationName, vars, storeMatches ? group : undefined));
      case 'LbProductsBySku':
        return json(this.#products(vars, storeMatches ? group : undefined));
      case 'LbVariants':
        return json(this.#variants(vars));
      case 'LbRefineProduct':
        return json(this.#refine(vars));
      case 'LbCategories':
        return json(this.#categories(storeMatches ? group : undefined));
      default:
        return json(
          {
            errors: [
              {
                message: `Unknown operation ${body.operationName}`,
                extensions: { classification: 'ValidationError' },
              },
            ],
          },
          400,
        );
    }
  };

  /**
   * Commerce Optimizer mode (ADR-0013, shapes assumed from public docs): the view in `AC-View-ID` decides what is
   * visible (no customer groups), `AC-Price-Book-ID: wholesale` prices as group 2 does, and an `AC-Policy-{attribute}`
   * header keeps only products whose attribute has that value. Only the operations the optimizer tools send are known;
   * `categories` is not one of them, so a tool that wrongly sends it fails the test.
   */
  async #optimizer(
    url: string,
    headers: Record<string, string>,
    body: { operationName?: string; variables?: Record<string, unknown> },
  ): Promise<Response> {
    if (
      new URL(url).hostname.endsWith('.api.commerce.adobe.com') &&
      !url.endsWith(`/${FAKE_TENANT_ID}/graphql`)
    )
      return json({ message: 'Not found' }, 404);
    const view = headers['ac-view-id'];
    const inView: ((p: FakeProduct) => boolean) | undefined =
      view === FAKE_VIEW_ID
        ? () => true
        : view === FAKE_VIEW_LIGHTING_ID
          ? (p) => p.categories.some((c) => c.startsWith('camping/lighting'))
          : undefined;
    if (inView === undefined) return json({ errors: [{ message: 'Catalog view not found' }] });
    const policies = Object.entries(headers)
      .filter(([k]) => k.startsWith('ac-policy-'))
      .map(([k, v]) => [k.slice('ac-policy-'.length), v] as const);
    const viewFilter = (p: FakeProduct) =>
      inView(p) &&
      policies.every(([attr, value]) => p.attributes[attr]?.toLowerCase() === value.toLowerCase());
    const group = headers['ac-price-book-id'] === 'wholesale' ? '2' : '0';
    const vars = body.variables ?? {};
    switch (body.operationName) {
      case 'LbAttributeMetadata':
        return json({ data: { attributeMetadata: { filterableInSearch: FILTERABLE, sortable: SORTABLE } } });
      case 'LbProductSearchOptimizer':
      case 'LbProductProbeOptimizer': {
        const res = this.#search('LbProductSearch', vars, group, viewFilter) as {
          data?: { productSearch: { items: Record<string, unknown>[]; facets?: unknown } };
        };
        const ps = res.data?.productSearch;
        if (ps === undefined) return json(res);
        const items = ps.items.map((i) => ({ productView: i['productView'] }));
        const probe = body.operationName === 'LbProductProbeOptimizer';
        return json({
          ...res,
          data: { productSearch: { ...ps, items, ...(probe ? { facets: undefined } : {}) } },
        });
      }
      case 'LbProductsBySku':
        return json(this.#products(vars, group, viewFilter));
      case 'LbVariants':
        return json(this.#variants(vars));
      case 'LbRefineProduct':
        return json(this.#refine(vars));
      default:
        return json(
          {
            errors: [
              {
                message: `Unknown operation ${body.operationName}`,
                extensions: { classification: 'ValidationError' },
              },
            ],
          },
          400,
        );
    }
  }

  async #group(hash: string): Promise<string | undefined> {
    for (const id of GROUP_IDS) if ((await sha1(id)) === hash) return id;
    return undefined;
  }

  #visible(p: FakeProduct, group: string): boolean {
    return p.groups === undefined || p.groups.includes(group);
  }

  #matches(p: FakeProduct, c: Clause): boolean {
    const value = (attr: string): string | string[] | number | undefined => {
      switch (attr) {
        case 'sku':
          return p.sku;
        case 'visibility':
          return p.visibility;
        case 'inStock':
          return String(p.inStock);
        case 'categories':
        case 'categoryPath':
          return [...p.categories];
        case 'price':
          return p.prices['0'];
        default:
          return p.attributes[attr];
      }
    };
    const v = value(c.attribute);
    const has = (x: string) => (Array.isArray(v) ? v.includes(x) : String(v) === x);
    if (c.eq !== undefined) return has(c.eq);
    if (c.in !== undefined) return c.in.some(has);
    if (c.range !== undefined) {
      const n = typeof v === 'number' ? v : Number(v);
      return (
        (c.range.from === undefined || n >= c.range.from) && (c.range.to === undefined || n <= c.range.to)
      );
    }
    return true;
  }

  #search(
    op: string,
    vars: Record<string, unknown>,
    group: string | undefined,
    viewFilter?: (p: FakeProduct) => boolean,
  ) {
    const phrase = String(vars['phrase'] ?? '')
      .toLowerCase()
      .trim();
    const filters = (vars['filter'] ?? []) as Clause[];
    const unknownAttr = filters.find(
      (f) =>
        !['sku', 'visibility', 'inStock', 'categories', 'categoryPath', 'categoryIds', 'price'].includes(
          f.attribute,
        ) && !FILTERABLE.some((a) => a.attribute === f.attribute),
    );
    if (unknownAttr) {
      return {
        errors: [
          {
            message: `Attribute ${unknownAttr.attribute} is not filterable`,
            extensions: { classification: 'ValidationError' },
          },
        ],
      };
    }
    const pageSize = Number(vars['page_size'] ?? 20);
    const page = Number(vars['current_page'] ?? 1);
    let hits =
      group === undefined
        ? []
        : this.catalog.filter((p) => (viewFilter ? viewFilter(p) : this.#visible(p, group)));
    hits = hits.filter((p) => filters.every((f) => this.#matches(p, f)));
    if (phrase !== '') {
      const words = phrase.split(/\s+/);
      hits = hits.filter(
        (p) =>
          p.visibility.includes('Search') &&
          words.every((w) =>
            `${p.name} ${p.description} ${Object.values(p.attributes).join(' ')}`.toLowerCase().includes(w),
          ),
      );
    } else if (!filters.some((f) => f.attribute === 'sku')) {
      hits = hits.filter((p) => p.visibility !== 'Not Visible Individually');
    }
    const sort = ((vars['sort'] ?? []) as { attribute: string; direction: string }[])[0];
    if (sort?.attribute === 'price')
      hits = [...hits].sort(
        (a, b) => ((a.prices['0'] ?? 0) - (b.prices['0'] ?? 0)) * (sort.direction === 'DESC' ? -1 : 1),
      );
    if (sort?.attribute === 'name')
      hits = [...hits].sort((a, b) => a.name.localeCompare(b.name) * (sort.direction === 'DESC' ? -1 : 1));
    const slice = hits.slice((page - 1) * pageSize, page * pageSize);
    const listing = op === 'LbListingScan' || op === 'LbListingScanStorefront';
    const withView = op === 'LbProductSearch' || op === 'LbListingScan';
    const completion: unknown[] = [];
    const items = slice.map((p, i) => {
      const price = p.prices[group ?? '0'] ?? p.prices['0'];
      const money = price === undefined ? null : { value: price, currency: 'USD' };
      const item: Record<string, unknown> = {
        product: {
          __typename: p.type === 'simple' ? 'SimpleProduct' : 'ConfigurableProduct',
          sku: p.sku,
          name: p.name,
          canonical_url: p.noUrl ? null : `https://shop.example.test/${p.urlKey ?? p.sku.toLowerCase()}.html`,
          ...(listing
            ? { image: { url: p.noImage ? null : `https://media.example.test/${p.sku}.jpg` } }
            : {}),
          price_range: {
            minimum_price: { final_price: money, regular_price: money },
            maximum_price: { final_price: money, regular_price: money },
          },
        },
      };
      if (op !== 'LbProductProbe' && !listing)
        item['highlights'] = phrase ? [{ attribute: 'name', value: p.name, matched_words: [phrase] }] : [];
      if (withView) {
        if (p.viewMissing) {
          item['productView'] = null;
          completion.push({
            message: 'Cannot return null for non-nullable field SimpleProductView.id',
            path: ['productSearch', 'items', i, 'productView', 'id'],
          });
        } else {
          item['productView'] = this.#view(p, money, false, listing);
        }
      }
      return item;
    });
    const facets =
      op === 'LbProductSearch' || op === 'LbProductSearchStorefront'
        ? [
            ...(this.#opts.facetAttributes ?? ['color', 'material']).flatMap((attr) => {
              const values = [
                ...new Set(hits.map((p) => p.attributes[attr]).filter((v): v is string => v !== undefined)),
              ];
              if (values.length === 0) return [];
              return [
                {
                  title: attr[0]?.toUpperCase() + attr.slice(1),
                  attribute: attr,
                  buckets: values.map((c) => ({
                    __typename: 'ScalarBucket',
                    title: c,
                    id: c,
                    count: hits.filter((p) => p.attributes[attr] === c).length,
                  })),
                },
              ];
            }),
            {
              title: 'Price',
              attribute: 'price',
              buckets: [
                {
                  __typename: 'RangeBucket',
                  title: '0-100',
                  from: 0,
                  to: 100,
                  count: hits.filter((p) => (p.prices['0'] ?? 0) < 100).length,
                },
              ],
            },
            ...(this.#opts.extraFacets ?? []),
          ]
        : undefined;
    return {
      data: {
        productSearch: {
          total_count: hits.length,
          page_info: {
            current_page: page,
            page_size: pageSize,
            total_pages: Math.max(1, Math.ceil(hits.length / pageSize)),
          },
          items,
          ...(facets ? { facets } : {}),
        },
      },
      ...(completion.length ? { extensions: { valueCompletion: completion } } : {}),
    };
  }

  /**
   * The search popover: the first products for a partial phrase, plus `suggestions` (names of matching products) and
   * `related_terms` (other words from those names), all derived from the catalog. Whether the real service answers
   * for so short a phrase is to-verify (docs/RESEARCH.md).
   */
  #suggestions(op: string, vars: Record<string, unknown>, group: string | undefined) {
    const res = this.#search(
      op === 'LbSearchSuggestions'
        ? 'LbProductSearch'
        : op === 'LbCheckSearchQuery'
          ? 'LbProductProbe'
          : 'LbProductSearchStorefront',
      vars,
      group,
    ) as { data?: { productSearch: Record<string, unknown> } };
    const search = res.data?.productSearch;
    if (!search) return res;
    const phrase = String(vars['phrase'] ?? '')
      .toLowerCase()
      .trim();
    const matching = (group === undefined ? [] : this.catalog.filter((p) => this.#visible(p, group))).filter(
      (p) => p.visibility.includes('Search') && p.name.toLowerCase().includes(phrase),
    );
    const suggestions = [...new Set(matching.map((p) => p.name.toLowerCase()))].slice(0, 5);
    const related = [
      ...new Set(
        matching.flatMap((p) => p.name.toLowerCase().split(/\s+/)).filter((w) => !phrase.includes(w)),
      ),
    ].slice(0, 5);
    return { ...res, data: { productSearch: { ...search, suggestions, related_terms: related } } };
  }

  #view(p: FakeProduct, money: { value: number; currency: string } | null, detail: boolean, listing = false) {
    const amount = { amount: money };
    const base: Record<string, unknown> = {
      __typename: p.type === 'simple' ? 'SimpleProductView' : 'ComplexProductView',
      id: `id-${p.sku}`,
      sku: p.sku,
      name: p.name,
      url: p.noUrl ? null : `https://shop.example.test/${p.urlKey ?? p.sku.toLowerCase()}.html`,
      urlKey: p.urlKey ?? p.sku.toLowerCase(),
    };
    if (listing) {
      base['inStock'] = p.inStock;
      base['images'] = p.noImage ? [] : [{ url: `https://media.example.test/${p.sku}.jpg` }];
    }
    if (p.type === 'simple') base['price'] = { final: amount, regular: amount };
    else
      base['priceRange'] = {
        minimum: { final: amount, regular: amount },
        maximum: { final: amount, regular: amount },
      };
    if (detail) {
      base['inStock'] = p.inStock;
      base['shortDescription'] = p.description;
      base['attributes'] = Object.entries(p.attributes).map(([name, value]) => ({
        name,
        label: name[0]?.toUpperCase() + name.slice(1),
        value,
      }));
      base['images'] = [
        { url: `https://media.example.test/${p.sku}.jpg`, label: p.name, roles: ['image', 'thumbnail'] },
      ];
      if (p.options)
        base['options'] = p.options.map((o) => ({
          id: o.id,
          title: o.title,
          required: true,
          values: o.values.map((v) => ({ id: v.id, title: v.title })),
        }));
    }
    return base;
  }

  /**
   * `products(skus:)`: every requested product of the store view regardless of search visibility. Assumed to honour
   * customer-group restrictions like `categories` does (to-verify: docs/RESEARCH.md). No view data, no row.
   */
  #products(
    vars: Record<string, unknown>,
    group: string | undefined,
    viewFilter?: (p: FakeProduct) => boolean,
  ) {
    const skus = (vars['skus'] ?? []) as string[];
    const products =
      group === undefined
        ? []
        : this.catalog
            .filter(
              (p) =>
                skus.includes(p.sku) &&
                (viewFilter ? viewFilter(p) : this.#visible(p, group)) &&
                !p.viewMissing,
            )
            .map((p) => {
              const price = p.prices[group] ?? p.prices['0'];
              return this.#view(p, price === undefined ? null : { value: price, currency: 'USD' }, true);
            });
    return { data: { products } };
  }

  /** `categories`: every category of the store view the customer group may see, in one response. */
  #categories(group: string | undefined) {
    const poison = this.#opts.poison;
    const all = this.#opts.categories ?? CATEGORIES;
    const categories =
      group === undefined
        ? []
        : all
            .filter((c) => c.groups === undefined || c.groups.includes(group))
            .map((c) => ({
              id: c.id,
              name: poison === undefined ? c.name : `${c.name} ${poison}`,
              urlPath: c.urlPath,
              urlKey: c.urlPath === null ? null : (c.urlPath.split('/').pop() ?? null),
              level: c.level,
              parentId: c.parentId,
              position: c.position,
              roles: ['visible_in_menu'],
            }));
    return { data: { categories } };
  }

  #variants(vars: Record<string, unknown>) {
    const p = this.catalog.find((x) => x.sku === vars['sku']);
    const optionIds = (vars['optionIds'] ?? []) as string[];
    // Variants are listed per value of the first option (size); refineProduct models combinations.
    const all = p?.options?.[0]?.values ?? [];
    const chosen = optionIds.length ? all.filter((v) => optionIds.includes(v.id)) : all;
    const size = Number(vars['pageSize'] ?? 25);
    const start = vars['cursor'] === undefined ? 0 : Number(vars['cursor']);
    const page = chosen.slice(start, start + size);
    return {
      data: {
        variants: {
          variants: page.map((v) => ({
            selections: [v.id],
            product: {
              __typename: 'SimpleProductView',
              sku: v.sku,
              name: `${p?.name} ${v.title}`,
              attributes: [],
              price: { final: { amount: { value: p?.prices['0'], currency: 'USD' } } },
            },
          })),
          cursor: start + size < chosen.length ? String(start + size) : null,
        },
      },
    };
  }

  /**
   * `refineProduct`: a partial selection answers the configurable parent with the options still to choose (values with
   * their own stock); a complete selection answers the child with its price and stock; a selection naming no known
   * option value, or two values of one option, answers null. A child is sellable unless the catalog marks the
   * product out of stock (every size L child of the synthetic jacket).
   */
  #refine(vars: Record<string, unknown>) {
    const p = this.catalog.find((x) => x.sku === vars['sku']);
    const ids = (vars['optionIds'] ?? []) as string[];
    const options = p?.options ?? [];
    const chosen = options.map((o) => o.values.filter((x) => ids.includes(x.id)));
    const known = options.flatMap((o) => o.values).map((x) => x.id);
    if (
      !p ||
      options.length === 0 ||
      ids.some((id) => !known.includes(id)) ||
      chosen.some((c) => c.length > 1)
    )
      return { data: { refineProduct: null } };
    const price = p.prices['0'];
    const money = price === undefined ? null : { value: price, currency: 'USD' };
    if (chosen.every((c) => c.length === 1)) {
      const picked = chosen.flat();
      const sku = `${p.sku}-${picked.map((v) => v.title.toUpperCase()).join('-')}`;
      const sellable = p.inStock && !picked.some((v) => OUT_OF_STOCK_VALUES.includes(v.id));
      return {
        data: {
          refineProduct: {
            __typename: 'SimpleProductView',
            id: `id-${sku}`,
            sku,
            name: `${p.name} ${picked.map((v) => v.title).join(' ')}`,
            inStock: sellable,
            addToCartAllowed: sellable,
            lowStock: false,
            attributes: [],
            price: { final: { amount: money }, regular: { amount: money } },
          },
        },
      };
    }
    return {
      data: {
        refineProduct: {
          __typename: 'ComplexProductView',
          id: `id-${p.sku}`,
          sku: p.sku,
          name: p.name,
          inStock: p.inStock,
          addToCartAllowed: p.inStock,
          lowStock: false,
          attributes: [],
          priceRange: {
            minimum: { final: { amount: money }, regular: { amount: money } },
            maximum: { final: { amount: money }, regular: { amount: money } },
          },
          options: options.map((o) => ({
            id: o.id,
            title: o.title,
            required: true,
            values: o.values.map((v) => ({
              id: v.id,
              title: v.title,
              inStock: !OUT_OF_STOCK_VALUES.includes(v.id),
            })),
          })),
        },
      },
    };
  }
}

/** Option values whose children are out of stock (size L of the synthetic jacket). */
const OUT_OF_STOCK_VALUES = ['opt-size-l'];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
