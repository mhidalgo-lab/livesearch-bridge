// SPDX-License-Identifier: Apache-2.0
// Writes, wave 2 (P8-07): the one merchandising rule of a category. It has no status in the service, so every write
// is live at once (ADR-0021). Category paths from the service are upstream text and stay out of messages.
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, LbError } from '../../errors.ts';
import { queryAdmin } from '../../graphql/admin-client.ts';
import { defineDocument } from '../../graphql/document.ts';
import { trimSlashes } from '../../livesearch/categories.ts';
import type { AdminScope } from '../../livesearch/scope.ts';
import type { ToolDefinition } from '../../tool.ts';
import { defineWriteTool } from '../../writes/define.ts';
import { readTarget } from '../../writes/state.ts';
import type { ChangePlan, ChangeTarget, WriteItem } from '../../writes/types.ts';
import { CATEGORY_LIST_MAX_BYTES } from '../admin/merchandising-rules.ts';
import { sameSku } from '../admin/rule-judge.ts';
import { actionsArg, checkActions, eventsOf, type Lookup, livePreview, toEvent } from './rule-parts.ts';

interface Entry {
  categoryId: string | null;
  path: string | null;
  urlPath: string | null;
  parentRuleId: string | null;
}

const FIND_CATEGORY = defineDocument<
  { categoryRules: { categoryRules: Array<Entry | null> | null } | null },
  Record<string, never>
>('query LbWriteFindCategory { categoryRules { categoryRules { categoryId path urlPath parentRuleId } } }', {
  api: 'admin',
  maxResponseBytes: CATEGORY_LIST_MAX_BYTES,
});

const categoryArg = z
  .string()
  .min(1)
  .max(256)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'a category URL path such as camping/tents')
  .describe('Exact category URL path, e.g. camping/tents.');

type CategoryTarget = Extract<ChangeTarget, { kind: 'category-rule' }>;

/** The one category the rule list has at this path. */
async function findCategory(ctx: ToolContext, scope: AdminScope, input: string): Promise<CategoryTarget> {
  const wanted = trimSlashes(input);
  const { data, warnings } = await queryAdmin(ctx, scope, FIND_CATEGORY, {}, { cache: false });
  const hits = new Map<string, Pick<CategoryTarget, 'path' | 'urlPath'>>();
  let inherited = false;
  for (const c of data.categoryRules?.categoryRules ?? []) {
    const path = c?.path || c?.urlPath;
    if (c?.categoryId && path && (c.path === wanted || c.urlPath === wanted)) {
      hits.set(c.categoryId, { path, ...(c.urlPath ? { urlPath: c.urlPath } : {}) });
      // The rule detail is empty for a category without a rule of its own, so only this list shows inheritance.
      if (c.parentRuleId) inherited = true;
    }
  }
  const [hit, ...more] = [...hits];
  if (hit === undefined)
    throw new LbError(ErrorCode.NotFound, 'The category rule list has no category with that path.', {
      hint: 'Pass the exact URL path; list_categories shows paths, list_merchandising_rules (kind category) the rules.',
    });
  if (more.length > 0 || warnings.length > 0)
    throw new LbError(ErrorCode.WriteRefused, 'That path does not name exactly one category.', {
      hint: 'Nothing was written. Make this change in the Commerce admin.',
    });
  if (inherited)
    throw new LbError(ErrorCode.WriteRefused, 'This category takes its rule from a parent category.', {
      hint: 'What a rule of its own does to that is not known, so it is read-only here. Change it in the Commerce admin.',
    });
  return { kind: 'category-rule', categoryId: hit[0], ...hit[1] };
}

/** One browse of the category, in its own order. */
const browse = (path: string): Lookup[] => [
  {
    label: path,
    phrase: '',
    filter: [{ attribute: 'categoryPath', eq: path }],
    sort: [{ attribute: 'position', direction: 'ASC' }],
  },
];

async function preview(
  ctx: ToolContext,
  scope: AdminScope,
  target: CategoryTarget,
  before: WriteItem | null,
  after: WriteItem | null,
): Promise<Pick<ChangePlan, 'preview' | 'notes'>> {
  return livePreview(ctx, scope, browse(target.urlPath ?? target.path), eventsOf(before), eventsOf(after));
}

export const setCategoryRule: ToolDefinition = defineWriteTool({
  name: 'set_category_rule',
  title: 'Set a category rule',
  description:
    'Set which SKUs one category page pins, boosts, buries or hides: creates its merchandising rule or replaces all its actions. No disabled state: once approved it is live, with no second step. A person must approve; you cannot. Inherited and subcategory rules are refused. The preview browses the category today. For search phrases use create_search_rule. Cold call: up to 6 Live Search requests. Not paged.',
  kind: 'destructive',
  // categoryRules (1) + categoryRuleDetail (1) + one browse (1).
  planCost: 3,
  input: { category_path: categoryArg, actions: actionsArg('Every action of the rule.').min(1) },
  async plan(args, ctx, scope) {
    checkActions(args.actions);
    const target = await findCategory(ctx, scope, args.category_path);
    const state = await readTarget(ctx, scope, target);
    const before = state.items[0] ?? null;
    const old = eventsOf(before);
    const events = args.actions.map((a) =>
      toEvent(
        a,
        old.find((e) => sameSku(String(e['targetValue']), a.sku)),
      ),
    );
    const after: WriteItem = {
      ...(before ?? { categoryId: target.categoryId }),
      rankingType: before?.['rankingType'] ?? 'NONE',
      events,
      applyToSubcategories: false,
      preview: false,
    };
    return {
      target,
      itemId: target.categoryId,
      before,
      after,
      baseHash: state.hash,
      live: true,
      warnings: [
        'Category rules have no inactive state: this is live on the category page as soon as it is approved, and there is no second step.',
        ...(before === null ? [] : ['It replaces every action the current rule has.']),
      ],
      ...(await preview(ctx, scope, target, before, after)),
    };
  },
});

export const deleteCategoryRule: ToolDefinition = defineWriteTool({
  name: 'delete_category_rule',
  title: 'Delete a category rule',
  description:
    'Delete the merchandising rule of a category page, by category_path: the default order returns. A person must approve; you cannot, and it is live at once. To change actions use set_category_rule. undo_change can propose a new rule with the old content. Cold call: up to 6 Live Search requests. Not paged.',
  kind: 'destructive',
  planCost: 3,
  input: { category_path: categoryArg },
  async plan(args, ctx, scope) {
    const target = await findCategory(ctx, scope, args.category_path);
    const state = await readTarget(ctx, scope, target);
    const before = state.items[0];
    if (before === undefined)
      throw new LbError(ErrorCode.NotFound, 'That category has no rule of its own.', {
        hint: 'list_merchandising_rules (kind category) shows the categories with a rule.',
      });
    return {
      target,
      itemId: target.categoryId,
      before,
      after: null,
      baseHash: state.hash,
      live: true,
      warnings: ['The category page goes back to its default order as soon as you approve.'],
      ...(await preview(ctx, scope, target, before, null)),
    };
  },
});
