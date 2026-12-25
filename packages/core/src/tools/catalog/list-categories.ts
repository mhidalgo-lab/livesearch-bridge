// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import {
  type CategoryNode,
  categoryResolutionOutput,
  loadCategoryTree,
  MAX_CATEGORY_ROWS,
  type ResolvedCategory,
  resolveInTree,
} from '../../livesearch/categories.ts';
import { describeScope, scopeFingerprint } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { bindingHash, decodeCursor, encodeCursor } from '../../paging.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  categoryPathArg,
  cursorArg,
  customerGroupArg,
  formatArg,
  limitArg,
  resolveCommerceScope,
  scopeArg,
} from '../common.ts';

const input = z.object({
  parent_path: categoryPathArg.describe(
    'Only this category and the categories below it: a URL path (e.g. camping) or a category name. Default: the whole tree.',
  ),
  depth: z
    .number()
    .int()
    .min(0)
    .max(20)
    .optional()
    .describe(
      'Levels below parent_path (or below the root) to include, e.g. 1 for direct children only. Default: all.',
    ),
  contains: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Keep categories whose name or path contains this text (case-insensitive), e.g. jacket.'),
  scope: scopeArg,
  customer_group: customerGroupArg,
  limit: limitArg(100, 50),
  cursor: cursorArg,
  format: formatArg,
});

const COLUMNS = ['path', 'name', 'level', 'position', 'children', 'id'];

export const listCategories: ToolDefinition = defineTool({
  name: 'list_categories',
  title: 'List categories',
  description:
    'List the category tree (menu) a guest or customer group can browse in a store view: category names, URL paths (what category_path takes), levels, positions and subcategory counts, optionally below a parent category, to a depth or matching text. Use it to look up the path of a category name. Use search_products for the products in a category. Paged: pass nextCursor back as cursor.',
  kind: 'read',
  group: 'catalog',
  // One `categories` request; none when the tree is cached.
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveCommerceScope(ctx, args, 'list_categories');
    const binding = bindingHash({
      tool: 'list_categories',
      scope: scopeFingerprint(scope),
      parent: args.parent_path ?? null,
      depth: args.depth ?? null,
      contains: args.contains ?? null,
    });
    const paging =
      args.cursor === undefined ? { page: 1, size: args.limit } : decodeCursor(args.cursor, binding);
    const page = typeof paging.page === 'number' ? paging.page : 1;
    const size = Math.min(paging.size, ctx.limits.maxRows);

    const tree = await loadCategoryTree(ctx, scope);
    const notes: string[] = [];
    const childCount = new Map<string, number>();
    for (const n of tree.nodes) childCount.set(n.parentId, (childCount.get(n.parentId) ?? 0) + 1);

    let parent: CategoryNode | undefined;
    let resolved: ResolvedCategory | undefined;
    if (args.parent_path !== undefined) {
      resolved = resolveInTree(tree.nodes, args.parent_path);
      parent = tree.nodes.find((n) => n.path === resolved?.path);
    }
    const levelOf = (n: CategoryNode) => n.level ?? (n.path === '' ? 1 : n.path.split('/').length + 1);
    const baseLevel = parent === undefined ? 1 : levelOf(parent);
    const needle = args.contains?.toLowerCase();
    const rows = tree.nodes
      .filter((n) => {
        if (parent !== undefined && n.path !== parent.path && !n.path.startsWith(`${parent.path}/`))
          return false;
        if (parent === undefined && resolved !== undefined) return false;
        if (args.depth !== undefined && levelOf(n) - baseLevel > args.depth) return false;
        if (
          needle !== undefined &&
          !n.name.toLowerCase().includes(needle) &&
          !n.path.toLowerCase().includes(needle)
        )
          return false;
        return true;
      })
      .map((n) => ({
        path: n.path,
        name: n.name,
        level: n.level ?? '',
        position: n.position ?? '',
        children: childCount.get(n.id) ?? 0,
        id: n.id,
        roles: n.roles,
      }));

    const start = (page - 1) * size;
    const items = rows.slice(start, start + size);
    const nextCursor = start + size < rows.length ? encodeCursor(page + 1, size, binding) : undefined;
    const resolution = categoryResolutionOutput(args.parent_path ?? '', resolved, 'parent_path');
    notes.push(...resolution.notes);
    if (resolved !== undefined && parent === undefined) {
      notes.push('parent_path is not in the category tree this scope and customer group can see.');
    }
    if (tree.rowsCut > 0) {
      notes.push(
        `Partial: the category tree has more than ${MAX_CATEGORY_ROWS} categories; ${tree.rowsCut} were left out. Narrow with parent_path or contains.`,
      );
    }
    if (tree.cached) notes.push('From the category cache (refreshed every 10 minutes).');
    notes.push(
      'Category permissions can hide categories per customer group: pass customer_group to see another group’s tree.',
    );
    return shapeResult(ctx, {
      summary: `${rows.length} categor${rows.length === 1 ? 'y' : 'ies'} match in scope "${scope.name}" (tree of ${tree.nodes.length}); showing ${items.length} from row ${rows.length === 0 ? 0 : start + 1}.`,
      notes,
      format: args.format,
      blocks: [...resolution.blocks, { source: 'categories', rows: items, columns: COLUMNS }],
      structured: {
        scope: describeScope(scope),
        totalCount: rows.length,
        treeSize: tree.nodes.length,
        ...resolution.structured,
        partial: tree.rowsCut > 0,
        page,
        items,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
      meta: { partial: tree.rowsCut > 0 },
    });
  },
});
