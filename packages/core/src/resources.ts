// SPDX-License-Identifier: Apache-2.0
// Static reference resources: our own text, the same for every caller, no upstream data.

export interface StaticResource {
  readonly id: string;
  readonly uri: string;
  readonly title: string;
  readonly description: string;
  readonly mimeType: 'text/markdown';
  readonly text: string;
}

const FILTERS_GUIDE = `# Live Search filters and sort

Tools that search take \`filters\` (ANDed) and \`sort\`.

## Filters

Each filter names one attribute code and exactly one condition:

| Condition | Example | Meaning |
|---|---|---|
| \`eq\` | \`{"attribute": "color", "eq": "Blue"}\` | exact value |
| \`in\` | \`{"attribute": "size", "in": ["M", "L"]}\` | any of the values |
| \`from\` / \`to\` | \`{"attribute": "price", "from": 10, "to": 50}\` | numeric range |

- A custom attribute must be *filterable in search* for the store, and its metadata synced, before it can be used. \`list_search_attributes\` lists what the scope accepts.
- Always accepted: \`categoryPath\` (URL path such as \`men/tops\`), \`categoryIds\`, \`sku\`, \`visibility\`, \`inStock\`, \`price\`.
- \`category_path\` on a tool is a shortcut for a \`categoryPath\` filter.
- Visibility values are \`Catalog\`, \`Search\`, \`Catalog, Search\` and \`Not Visible Individually\`.

## Sort

\`[{"attribute": "price", "direction": "ASC"}]\`. Without a sort, results are in relevance order (with a phrase) or position order (browsing a category). Custom sort attributes must be *sortable*; \`list_search_attributes\` lists them.

## Scope

Results depend on the data space (environment id), the website, store and store view codes, and the customer group. \`whoami\` shows the scope each call uses; most tools take \`scope\` and \`customer_group\` to change it for one call.
`;

export const RESOURCES: readonly StaticResource[] = Object.freeze([
  {
    id: 'filters-reference',
    uri: 'livesearch://reference/filters',
    title: 'Filters and sort reference',
    description:
      'How to write filters and sort for the search tools, and which attributes are always accepted.',
    mimeType: 'text/markdown',
    text: FILTERS_GUIDE,
  },
]);
