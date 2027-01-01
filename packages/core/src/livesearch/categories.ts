// SPDX-License-Identifier: Apache-2.0
// The category tree (P2-01) and category name resolution (P2-02). `categories` returns every category the customer
// group may see in one response, so the tree is read once, capped in rows as well as bytes, and cached as metadata.
// Category names and paths are catalog text: they only ever reach the agent inside a data block.
import type { ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { peekCached, queryLiveSearch } from '../graphql/client.ts';
import { CATEGORIES_TREE, type CategoriesData } from './documents.ts';
import type { StoreScope } from './scope.ts';

/** Rows kept from one `categories` response; the rest are dropped and the tree is reported as partial. */
export const MAX_CATEGORY_ROWS = 50_000;

/** A URL path such as `camping/tents`: what `categoryPath` filters take. */
export const CATEGORY_PATH_RE: RegExp = /^[A-Za-z0-9_\-/.]{1,256}$/;

export interface CategoryNode {
  readonly id: string;
  readonly name: string;
  /** URL path; empty for a root category, which has none. */
  readonly path: string;
  readonly level: number | undefined;
  readonly parentId: string;
  readonly position: number | undefined;
  readonly roles: string;
}

export interface CategoryTree {
  /** Sorted by path. */
  readonly nodes: readonly CategoryNode[];
  /** Rows the response held beyond MAX_CATEGORY_ROWS. */
  readonly rowsCut: number;
  readonly cached: boolean;
}

/** `categories` is served by Catalog Service only. */
export function requireCategoryApi(scope: StoreScope): void {
  if (scope.api === 'optimizer') {
    throw new LbError(
      ErrorCode.InputInvalid,
      'The category tree is not available for this API kind (optimizer): Commerce Optimizer has categoryTree, which this version does not read.',
      {
        hint: `Scope "${scope.name}" targets a catalog view. Pass a category URL path such as men/tops as category_path; it is used as given.`,
      },
    );
  }
  if (scope.api !== 'catalog-service') {
    throw new LbError(
      ErrorCode.InputInvalid,
      'The category tree is served by the catalog-service API only.',
      {
        hint: `Scope "${scope.name}" uses the storefront search API. Configure a scope with LB_API=catalog-service, or pass a category URL path such as men/tops.`,
      },
    );
  }
}

const NORMALISED = new WeakMap<object, Omit<CategoryTree, 'cached'>>();

function buildTree(data: CategoriesData, cachedAgeMs: number | undefined): CategoryTree {
  const raw = data.categories ?? [];
  const cached = cachedAgeMs !== undefined;
  // A cached response is the same object on every hit: reuse its normalised tree (and the folded names with it).
  const known = NORMALISED.get(raw);
  if (known !== undefined) return { ...known, cached };
  const kept = raw.length > MAX_CATEGORY_ROWS ? raw.slice(0, MAX_CATEGORY_ROWS) : raw;
  const nodes: CategoryNode[] = [];
  for (const c of kept) {
    if (c === null || typeof c.id !== 'string') continue;
    nodes.push({
      id: c.id,
      name: typeof c.name === 'string' ? c.name : '',
      path: typeof c.urlPath === 'string' ? c.urlPath : '',
      level: typeof c.level === 'number' ? c.level : undefined,
      parentId: typeof c.parentId === 'string' ? c.parentId : '',
      position: typeof c.position === 'number' ? c.position : undefined,
      roles: (c.roles ?? []).filter((r): r is string => typeof r === 'string').join(', '),
    });
  }
  nodes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const tree = { nodes, rowsCut: raw.length - kept.length };
  NORMALISED.set(raw, tree);
  return { ...tree, cached };
}

/** Reads the tree of a scope and customer group (one request, none when cached). */
export async function loadCategoryTree(ctx: ToolContext, scope: StoreScope): Promise<CategoryTree> {
  requireCategoryApi(scope);
  const { data, cachedAgeMs } = await queryLiveSearch(ctx, scope, CATEGORIES_TREE, {});
  if (data.categories == null)
    throw new LbError(ErrorCode.UpstreamError, 'The catalog service returned no category tree.', {
      hint: 'Try again shortly.',
    });
  return buildTree(data, cachedAgeMs);
}

/** The tree when it is already in the response cache; `undefined` when cold. Never makes a request. */
export async function peekCategoryTree(
  ctx: ToolContext,
  scope: StoreScope,
): Promise<CategoryTree | undefined> {
  if (scope.api !== 'catalog-service') return undefined;
  const hit = await peekCached(ctx, scope, CATEGORIES_TREE, {});
  return hit === undefined ? undefined : buildTree(hit.data, hit.cachedAgeMs);
}

/** How a `category_path` argument was understood. */
export interface ResolvedCategory {
  /** The URL path to filter on. */
  readonly path: string;
  /** `as-given`: used without the tree; `path`: found as a path; `name`/`partial`: resolved from a name. */
  readonly how: 'as-given' | 'path' | 'name' | 'partial';
  /** The matched category, when the tree was read. Catalog text: show it inside a data block only. */
  readonly match?: { readonly path: string; readonly name: string };
  /** Our words for the notes. */
  readonly note?: string;
}

const fold = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const MAX_CANDIDATES = 10;

function ambiguous(matches: readonly CategoryNode[]): LbError {
  return new LbError(ErrorCode.Ambiguous, `The category matches ${matches.length} categories.`, {
    hint: 'Pass one of the candidate paths (in details) as category_path, or run list_categories with contains.',
    details: {
      candidates: matches.slice(0, MAX_CANDIDATES).map((m) => ({ path: m.path, name: m.name })),
      ...(matches.length > MAX_CANDIDATES ? { moreCandidates: matches.length - MAX_CANDIDATES } : {}),
    },
  });
}

/** Folded names and paths per tree, computed once: resolution runs over up to 50 000 nodes per value. */
const FOLDED = new WeakMap<readonly CategoryNode[], { name: string[]; path: string[] }>();

function folded(nodes: readonly CategoryNode[]): { name: string[]; path: string[] } {
  let f = FOLDED.get(nodes);
  if (f === undefined) {
    f = { name: nodes.map((n) => fold(n.name)), path: nodes.map((n) => fold(n.path)) };
    FOLDED.set(nodes, f);
  }
  return f;
}

/** Longest value compared loosely: names are short, and folding a long value over every node costs CPU. */
const MAX_LOOSE_CHARS = 64;

/** Without the slashes at both ends, in linear time whatever the text. */
export function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '/') start++;
  while (end > start && value[end - 1] === '/') end--;
  return value.slice(start, end);
}

/**
 * Pure resolution over a tree: exact path, then case-insensitive path, then exact name, then a unique partial match
 * (a path ending in the value; for a value without a slash, also a name or path containing it).
 * Several candidate paths at the first step that has any give LB_AMBIGUOUS; none give LB_NOT_FOUND unless the value is
 * path-shaped, in which case it is used as given.
 */
export function resolveInTree(nodes: readonly CategoryNode[], value: string): ResolvedCategory {
  const exact = nodes.find((n) => n.path !== '' && n.path === value);
  if (exact) return { path: exact.path, how: 'path', match: { path: exact.path, name: exact.name } };
  const pathShaped = CATEGORY_PATH_RE.test(value);
  const lower = trimSlashes(value.toLowerCase());
  const f = folded(nodes);
  const fv = fold(value.slice(0, 4 * MAX_LOOSE_CHARS)).slice(0, MAX_LOOSE_CHARS);
  const steps: Array<[ResolvedCategory['how'], (n: CategoryNode, i: number) => boolean]> = [
    ['path', (n) => n.path.toLowerCase() === lower],
    ['name', (_n, i) => fv !== '' && f.name[i] === fv],
    ['partial', (n) => n.path.toLowerCase().endsWith(`/${lower}`)],
  ];
  // A value with a slash is a path: never matched loosely, so a valid path hidden from this group is not swapped for
  // a similar visible category. A single word may be a name ("jacket") and is.
  if (!value.includes('/') && fv !== '') {
    steps.push(['partial', (_n, i) => (f.name[i] ?? '').includes(fv) || (f.path[i] ?? '').includes(fv)]);
  }
  for (const [how, test] of steps) {
    const matches = nodes.filter((n, i) => n.path !== '' && test(n, i));
    // Categories can share a path (docs/RESEARCH.md §3), and a path is all a search takes: one path is one answer.
    if (matches.length > 0 && matches.every((m) => m.path === matches[0]?.path)) {
      const m = matches[0] as CategoryNode;
      return { path: m.path, how, match: { path: m.path, name: m.name } };
    }
    if (matches.length > 1) throw ambiguous(matches);
  }
  if (pathShaped) {
    return {
      path: value,
      how: 'as-given',
      note: 'category_path is not in the category tree this scope and customer group can see; it was searched as given.',
    };
  }
  throw new LbError(ErrorCode.NotFound, 'No category matches that name in this scope.', {
    hint: 'Run list_categories with contains to find the category and its path.',
  });
}

/**
 * Turns a `category_path` argument (a URL path, a partial path or a category name) into a URL path. On a
 * catalog-service scope it reads the cached tree (at most one request); elsewhere a path-shaped value is used as given.
 */
export async function resolveCategoryPath(
  ctx: ToolContext,
  scope: StoreScope,
  value: string,
): Promise<ResolvedCategory> {
  if (scope.api !== 'catalog-service') {
    if (CATEGORY_PATH_RE.test(value)) return { path: value, how: 'as-given' };
    throw new LbError(
      ErrorCode.InputInvalid,
      'Category names can only be resolved on a catalog-service scope.',
      {
        hint: 'Pass the category URL path (such as men/tops) as category_path.',
      },
    );
  }
  let tree: CategoryTree;
  try {
    tree = await loadCategoryTree(ctx, scope);
  } catch (e) {
    if (e instanceof LbError && e.code === ErrorCode.LimitResponseTooLarge && CATEGORY_PATH_RE.test(value)) {
      return {
        path: value,
        how: 'as-given',
        note: 'The category tree is too large to read, so category_path was used as given.',
      };
    }
    throw e;
  }
  const resolved = resolveInTree(tree.nodes, value);
  if (resolved.how === 'as-given' && tree.rowsCut > 0) {
    return {
      ...resolved,
      note: 'category_path is not in the part of the category tree that was read (the tree was cut); it was searched as given.',
    };
  }
  return resolved;
}

/** Notes and a data block describing a resolution, for tools that take `category_path`. */
export function categoryResolutionOutput(
  input: string,
  resolved: ResolvedCategory | undefined,
  argument = 'category_path',
): {
  notes: string[];
  blocks: Array<{ source: string; rows: Record<string, unknown>[]; columns: string[] }>;
  /** The same fact for `structuredContent`: `category`, or nothing when the input was used as it is. */
  structured: { category?: { input: string; path: string; name: string } };
} {
  if (resolved === undefined) return { notes: [], blocks: [], structured: {} };
  const notes = resolved.note === undefined ? [] : [resolved.note];
  if (resolved.how === 'as-given' || resolved.path === input) return { notes, blocks: [], structured: {} };
  const category = { input, path: resolved.path, name: resolved.match?.name ?? '' };
  notes.push(
    resolved.how === 'path'
      ? `${argument} matched a category path in another letter case; the category block shows the path used.`
      : `${argument} was resolved from a category name or partial path; the category block shows the path used.`,
  );
  return {
    notes,
    blocks: [
      {
        source: 'category',
        rows: [category],
        columns: ['input', 'path', 'name'],
      },
    ],
    structured: { category },
  };
}
