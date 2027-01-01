// SPDX-License-Identifier: Apache-2.0
// Resources: static reference text (ours, the same for every caller), the configured scopes, and two templates that read
// attribute metadata and the category tree of a scope through the same cached loaders the tools use. Upstream text
// in a resource is rendered inside the untrusted-data envelope, exactly as in a tool result (ADR-0008).
import { type McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import type { Completer } from './completion.ts';
import { freezeContext, type ToolContext } from './context.ts';
import { ErrorCode, isLbError, LbError, toProtocolError } from './errors.ts';
import {
  type CategoryNode,
  loadCategoryTree,
  MAX_CATEGORY_ROWS,
  requireCategoryApi,
} from './livesearch/categories.ts';
import { loadAttributeMetadata } from './livesearch/filters.ts';
import { isScopeName } from './livesearch/scope.ts';
import { envelope, newEnvelopeId } from './output/envelope.ts';
import { formatRows, type OutputCaps } from './output/format.ts';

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

A Commerce Optimizer scope (API kind \`optimizer\`) is a catalog view instead: region, tenant, view id, optional price book and policies. It has no customer group (\`customer_group\` is refused), no category tree and no diagnostics; search, facets, product, variants and attributes work.
`;

const SORT_GUIDE = `# Live Search sort rules

Tools that search take \`sort\`: up to 3 entries, applied in order, each \`{"attribute": "price", "direction": "ASC"}\`.
\`direction\` is \`ASC\` or \`DESC\` and defaults to \`ASC\`.

## Attributes

| Attribute | Use |
|---|---|
| \`relevance\` | Best match first. It only ranks when there is a search phrase; without one the order is not meaningful. |
| \`position\` | The merchandised order of a category. It only orders within a category (\`category_path\`). |
| \`name\` | Alphabetical by product name. |
| \`price\` | By price for the scope and customer group. |
| a custom attribute | Only when it is marked *sortable* for the store and its metadata is synced. \`list_search_attributes\` lists them. |

## Behaviour to know

- Without \`sort\`, a search with a phrase is in relevance order and a category browse is in position order.
- Sorting by a custom attribute that is not sortable is refused before the search is sent, with the closest names.
- Price depends on the customer group, so a price sort can order differently per group.
`;

const VISIBILITY_GUIDE = `# Product visibility values

Each product has a \`visibility\` that decides where it may appear. The values are:

| Value | Search pages | Category pages |
|---|---|---|
| \`Catalog\` | no | yes |
| \`Search\` | yes | no |
| \`Catalog, Search\` | yes | yes |
| \`Not Visible Individually\` | no | no |

- A \`filters\` entry on \`visibility\` takes these exact strings (for example \`{"attribute": "visibility", "eq": "Search"}\`).
- Live Search shows search pages the products visible in Search and category pages the products visible in Catalog; the tools do not add their own visibility filter.
- Variants of a configurable product are usually \`Not Visible Individually\`: they are reached through the parent, not listed.
- A product that is missing from a listing is often visible only in the other context. \`diagnose_product_visibility\` checks this for one SKU.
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
  {
    id: 'sort-reference',
    uri: 'livesearch://reference/sort',
    title: 'Sort rules reference',
    description:
      'Which sort attributes exist, what relevance and position mean, and how ties and groups behave.',
    mimeType: 'text/markdown',
    text: SORT_GUIDE,
  },
  {
    id: 'visibility-reference',
    uri: 'livesearch://reference/visibility',
    title: 'Visibility values reference',
    description:
      'The four product visibility values and where each one appears (search pages, category pages).',
    mimeType: 'text/markdown',
    text: VISIBILITY_GUIDE,
  },
]);

/** Most rows a scope resource renders (categories, attributes). The rest are counted in a note, never silently cut. */
export const RESOURCE_MAX_ROWS = 1_000;

const RESOURCE_CAPS: OutputCaps = Object.freeze({
  maxRows: RESOURCE_MAX_ROWS,
  maxValueChars: 200,
  maxBlockChars: 100_000,
  maxColumns: 8,
});

/** What a granted-tools check lets a caller read: a resource needs the tool that reads the same thing. */
const SCOPES_TOOL = 'whoami';
const ATTRIBUTES_TOOL = 'list_search_attributes';
const CATEGORIES_TOOL = 'list_categories';

/** What one finished read of a live resource looks like to an observer. Holds no content and no caller text. */
export interface ResourceReadEvent {
  readonly resource: 'scopes' | 'scope-attributes' | 'scope-categories';
  /** The configured scope that was read; undefined for the scope list and for a name that is not one. */
  readonly scope: string | undefined;
  readonly status: 'ok' | 'error';
  readonly errorCode: string | null;
  readonly durationMs: number;
  readonly upstreamRequests: number;
}

export interface LiveResourceOptions {
  /** A fresh context per read, like a tool call gets: its own call budget and request id. */
  readonly contextFor: () => ToolContext;
  readonly granted: readonly string[];
  readonly completers: { readonly scope: Completer };
  /** Set while the host has no configuration: nothing is listed per scope and every read fails with it. */
  readonly notConfigured?: LbError;
  readonly onRead?: ((event: ResourceReadEvent) => void) | undefined;
}

/** `livesearch://scopes` as JSON: our own configuration, never a key (not even its hint) and not the environment id. */
export function scopesDocument(ctx: ToolContext): string {
  const scopes = ctx.scopes.names().map((name) => {
    const s = ctx.scopes.get(name);
    if (s.api === 'optimizer') {
      return {
        scope: s.name,
        default: name === ctx.scopes.defaultName,
        environment: s.environment,
        api: s.api,
        region: s.region,
        viewId: s.viewId,
        ...(s.priceBookId === undefined ? {} : { priceBookId: s.priceBookId }),
      };
    }
    return {
      scope: s.name,
      default: name === ctx.scopes.defaultName,
      environment: s.environment,
      api: s.api,
      websiteCode: s.websiteCode,
      storeCode: s.storeCode,
      storeViewCode: s.storeViewCode,
      customerGroup: s.customerGroup,
    };
  });
  return JSON.stringify({ defaultScope: ctx.scopes.defaultName, scopes }, null, 2);
}

/** Summary and notes are ours; the rows are upstream text and go inside one envelope. */
function renderResource(
  ctx: ToolContext,
  spec: {
    summary: string;
    notes: readonly string[];
    source: string;
    rows: readonly object[];
    columns: readonly string[];
  },
): string {
  const notes = [...spec.notes];
  const f = formatRows(spec.rows, spec.columns, 'csv', RESOURCE_CAPS);
  if (f.rowsCut > 0)
    notes.push(`${f.rowsCut} more ${spec.source} rows are not shown (cap ${RESOURCE_MAX_ROWS}).`);
  if (f.blockCut) notes.push(`The ${spec.source} block was cut at a row boundary to keep it small.`);
  if (f.valuesCut > 0) notes.push(`${f.valuesCut} long value(s) were shortened.`);
  const body = spec.rows.length === 0 ? [] : [envelope(f.text, newEnvelopeId(ctx.random), spec.source)];
  return [spec.summary, ...notes.map((n) => `Note: ${n}`), ...body].join('\n');
}

/** First `RESOURCE_MAX_ROWS` categories by path; the tool `list_categories` pages through the rest. */
function categoryRows(nodes: readonly CategoryNode[]): object[] {
  const childCount = new Map<string, number>();
  for (const n of nodes) childCount.set(n.parentId, (childCount.get(n.parentId) ?? 0) + 1);
  return nodes.slice(0, RESOURCE_MAX_ROWS).map((n) => ({
    path: n.path,
    name: n.name,
    level: n.level ?? '',
    children: childCount.get(n.id) ?? 0,
    id: n.id,
  }));
}

/**
 * Registers `livesearch://scopes` and the two scope templates. Reads that touch upstream (attributes, categories) get a
 * context of their own and spend its call budget like a tool call; the scope list reads configuration only. Each
 * resource exists only when the caller holds the tool that reads the same data.
 */
export function registerLiveResources(server: McpServer, options: LiveResourceOptions): void {
  const { contextFor, granted, completers, notConfigured, onRead } = options;
  const newContext = (): ToolContext => {
    if (notConfigured !== undefined) throw notConfigured;
    return freezeContext({ ...contextFor(), grantedTools: granted });
  };
  /** One read with a context of its own, reported to the observer however it ends. */
  const read = async (
    resource: ResourceReadEvent['resource'],
    variables: Record<string, string | string[]> | undefined,
    run: (ctx: ToolContext) => Promise<string> | string,
  ): Promise<string> => {
    let ctx: ToolContext;
    try {
      ctx = newContext();
    } catch (error) {
      throw toProtocolError(error);
    }
    const started = ctx.clock.now();
    const asked = variables?.['scope'];
    const scope = typeof asked === 'string' && ctx.scopes.names().includes(asked) ? asked : undefined;
    const report = (errorCode: string | null) => {
      try {
        onRead?.({
          resource,
          scope,
          status: errorCode === null ? 'ok' : 'error',
          errorCode,
          durationMs: Math.max(0, ctx.clock.now() - started),
          upstreamRequests: ctx.admittedRequests?.() ?? ctx.budget.used,
        });
      } catch {
        // An observer never changes a result.
      }
    };
    try {
      const text = await run(ctx);
      report(null);
      return text;
    } catch (error) {
      report(isLbError(error) ? error.code : ErrorCode.Internal);
      throw toProtocolError(error);
    }
  };
  const scopeFrom = (ctx: ToolContext, variables: Record<string, string | string[]>) => {
    const raw = variables['scope'];
    const name = typeof raw === 'string' ? raw : '';
    if (!isScopeName(name)) {
      // The value is caller input: not echoed.
      throw new LbError(ErrorCode.ScopeUnknown, 'The scope in the resource URI is not a valid scope name.', {
        hint: `Use one of: ${ctx.scopes.names().join(', ')}. Read livesearch://scopes to see them.`,
      });
    }
    return ctx.scopes.get(name);
  };
  const listFor = (suffix: 'attributes' | 'categories', only?: (api: string) => boolean) => () => {
    if (notConfigured !== undefined) return { resources: [] };
    const ctx = newContext();
    return {
      resources: ctx.scopes
        .names()
        .filter((n) => only === undefined || only(ctx.scopes.get(n).api))
        .map((n) => ({
          uri: `livesearch://scopes/${n}/${suffix}`,
          name: `${n} ${suffix}`,
          mimeType: 'text/plain',
        })),
    };
  };

  if (granted.includes(SCOPES_TOOL)) {
    server.registerResource(
      'scopes',
      'livesearch://scopes',
      {
        title: 'Configured scopes',
        description:
          'The scopes this server can query: name, environment, API, website, store and store view codes, customer group. No keys.',
        mimeType: 'application/json',
      },
      async (uri: URL) => {
        const text = await read('scopes', undefined, scopesDocument);
        return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
      },
    );
  }
  if (granted.includes(ATTRIBUTES_TOOL)) {
    server.registerResource(
      'scope-attributes',
      new ResourceTemplate('livesearch://scopes/{scope}/attributes', {
        list: listFor('attributes'),
        complete: { scope: (value) => completers.scope(value) },
      }),
      {
        title: 'Search attributes of a scope',
        description: `Attributes that are filterable in search or sortable in a scope (first ${RESOURCE_MAX_ROWS}). One upstream request when not cached, like list_search_attributes.`,
        mimeType: 'text/plain',
      },
      async (uri: URL, variables) => {
        const text = await read('scope-attributes', variables, async (ctx) => {
          const scope = scopeFrom(ctx, variables);
          const { metadata, cached } = await loadAttributeMetadata(ctx, scope);
          const flags = new Map<
            string,
            { attribute: string; label: string; filterable: boolean; sortable: boolean; numeric: boolean }
          >();
          for (const [list, key] of [
            [metadata.filterable, 'filterable'],
            [metadata.sortable, 'sortable'],
          ] as const) {
            for (const a of list) {
              const row = flags.get(a.attribute) ?? {
                attribute: a.attribute,
                label: a.label,
                filterable: false,
                sortable: false,
                numeric: false,
              };
              row[key] = true;
              row.numeric = row.numeric || a.numeric;
              flags.set(a.attribute, row);
            }
          }
          const rows = [...flags.values()].sort((a, b) => a.attribute.localeCompare(b.attribute));
          return renderResource(ctx, {
            summary: `${rows.length} search attributes in scope "${scope.name}" (${metadata.filterable.length} filterable, ${metadata.sortable.length} sortable).`,
            notes: [
              'System attributes such as price, sku, visibility, inStock and categoryPath are always accepted and are not listed.',
              ...(cached ? ['From the metadata cache (refreshed every 10 minutes).'] : []),
            ],
            source: 'attributes',
            rows,
            columns: ['attribute', 'label', 'filterable', 'sortable', 'numeric'],
          });
        });
        return { contents: [{ uri: uri.href, mimeType: 'text/plain', text }] };
      },
    );
  }
  if (granted.includes(CATEGORIES_TOOL)) {
    server.registerResource(
      'scope-categories',
      new ResourceTemplate('livesearch://scopes/{scope}/categories', {
        list: listFor('categories', (api) => api === 'catalog-service'),
        complete: { scope: (value) => completers.scope(value) },
      }),
      {
        title: 'Category tree of a scope',
        description: `The first ${RESOURCE_MAX_ROWS} categories (by URL path) a scope's customer group can browse, with a note on the total. One upstream request when not cached; catalog-service scopes only.`,
        mimeType: 'text/plain',
      },
      async (uri: URL, variables) => {
        const text = await read('scope-categories', variables, async (ctx) => {
          const scope = scopeFrom(ctx, variables);
          requireCategoryApi(scope);
          const tree = await loadCategoryTree(ctx, scope);
          const notes = [
            'Paths and names are catalog text and sit inside the data block. Use list_categories to filter or page through the tree.',
          ];
          if (tree.nodes.length > RESOURCE_MAX_ROWS) {
            notes.push(
              `The tree has ${tree.nodes.length} categories; the first ${RESOURCE_MAX_ROWS} by path are shown.`,
            );
          }
          if (tree.rowsCut > 0) {
            notes.push(
              `Partial: the tree has more than ${MAX_CATEGORY_ROWS} categories; ${tree.rowsCut} were left out of what was read.`,
            );
          }
          if (tree.cached) notes.push('From the category cache (refreshed every 10 minutes).');
          return renderResource(ctx, {
            summary: `${tree.nodes.length} categories in scope "${scope.name}" for customer group ${scope.api === 'optimizer' ? 'n/a' : scope.customerGroup}.`,
            notes,
            source: 'categories',
            rows: categoryRows(tree.nodes),
            columns: ['path', 'name', 'level', 'children', 'id'],
          });
        });
        return { contents: [{ uri: uri.href, mimeType: 'text/plain', text }] };
      },
    );
  }
}
