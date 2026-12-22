// SPDX-License-Identifier: Apache-2.0
// list_changes and undo_change (ADR-0021, P8-05).
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, LbError } from '../../errors.ts';
import { writeKey } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { changeBlocks, defineWriteTool, requireWriteHost } from '../../writes/define.ts';
import { changeTitle, itemLabel } from '../../writes/describe.ts';
import { itemKey, readTarget, sameItem } from '../../writes/state.ts';
import { type ChangeRecord, statusAt, type WriteHost } from '../../writes/types.ts';
import { formatArg, limitArg } from '../common.ts';

const changeId = z
  .string()
  .regex(/^chg_[0-9a-f]{32}$/, 'a change id such as chg_ followed by 32 hex digits')
  .describe('Change id, as list_changes or a write tool shows it (chg_…).');

/** Whether the caller reaches the scope of a change, and that scope still is the store view the change was made for. */
function reaches(ctx: ToolContext, change: ChangeRecord): boolean {
  if (!ctx.scopes.names().includes(change.scopeName)) return false;
  const scope = ctx.scopes.get(change.scopeName);
  if (scope.api === 'optimizer' || scope.admin === undefined) return false;
  return writeKey({ ...scope, admin: scope.admin }) === change.writeKey;
}

/** A change of this workspace on a scope the caller reaches; anything else does not exist for them. */
async function visibleChange(ctx: ToolContext, host: WriteHost, id: string): Promise<ChangeRecord> {
  const change = await host.store.get(id);
  if (change === undefined || change.workspaceId !== host.workspaceId || !reaches(ctx, change))
    throw new LbError(ErrorCode.NotFound, 'There is no change with that id.', {
      hint: 'list_changes shows the recent ones.',
    });
  return change;
}

const iso = (at: number | null): string => (at === null ? '' : new Date(at).toISOString());

export const listChanges: ToolDefinition = defineTool({
  name: 'list_changes',
  title: 'List proposed and applied changes',
  description:
    'List recent changes the write tools proposed for synonyms and merchandising rules, newest first: what each one does, its scope and whether it is pending, applied, rejected, expired, failed or unknown. Pass id for one change in full. Use it after a person had time to approve a change, or to find the id for undo_change. Raise limit to see more. Not paged.',
  kind: 'read',
  group: 'writes',
  cost: 0,
  inputSchema: z.object({ id: changeId.optional(), limit: limitArg(50, 10), format: formatArg }),
  async handler(args, ctx) {
    const host = requireWriteHost(ctx);
    const now = ctx.clock.now();
    if (args.id !== undefined) {
      const change = await visibleChange(ctx, host, args.id);
      const status = statusAt(change, now);
      return shapeResult(ctx, {
        summary: `${changeTitle(change)} in scope "${change.scopeName}": ${status}.`,
        notes: status === 'pending' ? ['Waiting for a person to approve it; you cannot.'] : [],
        blocks: changeBlocks(change),
        structured: {
          change_id: change.id,
          status,
          outcome: change.outcome ?? '',
          proposed: iso(change.createdAt),
          decided: iso(change.decidedAt),
        },
      });
    }
    const items = (await host.store.list({ workspaceId: host.workspaceId, limit: args.limit }))
      .filter((c) => reaches(ctx, c))
      .map((c) => ({
        id: c.id,
        proposed: iso(c.createdAt),
        status: statusAt(c, now),
        change: changeTitle(c),
        item: itemLabel(c),
        scope: c.scopeName,
      }));
    return shapeResult(ctx, {
      summary: items.length === 0 ? 'No changes were proposed yet.' : `${items.length} recent change(s).`,
      format: args.format,
      blocks: [
        { source: 'changes', rows: items, columns: ['id', 'proposed', 'status', 'change', 'item', 'scope'] },
      ],
      structured: { items },
    });
  },
}) as unknown as ToolDefinition;

export const undoChange: ToolDefinition = defineWriteTool({
  name: 'undo_change',
  title: 'Undo a change',
  description:
    'Propose taking back an applied change by its change id: the synonym group or rule goes back to how it was. Refused when the item was edited again since. The undo is a change like any other: a person must approve it before anything is written. Use list_changes to find the id. Not paged.',
  kind: 'destructive',
  planCost: 1,
  input: { id: changeId },
  scopeName: async (args, ctx, host) => (await visibleChange(ctx, host, args.id)).scopeName,
  async plan(args, ctx, scope, host) {
    const change = await visibleChange(ctx, host, args.id);
    const status = statusAt(change, ctx.clock.now());
    if (status !== 'applied' && status !== 'unknown')
      throw new LbError(ErrorCode.WriteRefused, `This change is ${status}, so there is nothing to undo.`);
    const state = await readTarget(ctx, scope, change.target);
    const current = state.items.find((i) => itemKey(change.target, i) === change.itemId) ?? null;
    if (!sameItem(change.target, current, change.after))
      throw new LbError(ErrorCode.Conflict, 'The item is no longer as this change left it.', {
        hint: 'Undoing would overwrite a later edit. Read the item and propose the change you want instead.',
      });
    let after = change.before;
    if (after === null && change.target.kind === 'search-rules' && current?.['status'] !== 'INACTIVE')
      throw new LbError(ErrorCode.WriteRefused, 'Undoing this would delete an enabled rule.', {
        hint: 'Disable it with set_search_rule_status (status inactive), have that approved, then use delete_search_rule.',
      });
    if (after !== null && change.target.kind === 'category-rule') {
      // A deleted category rule comes back as a new rule; an existing one keeps its id.
      const { ruleId: _old, ...rest } = after;
      after = current === null ? rest : { ...rest, ruleId: current['ruleId'] };
    }
    const active = (item: ChangeRecord['before']) =>
      item !== null && (change.target.kind !== 'search-rules' || item['status'] === 'ACTIVE');
    return {
      target: change.target,
      itemId: change.itemId,
      before: current,
      after,
      baseHash: state.hash,
      live: active(current) || active(after),
      undoOf: change.id,
    };
  },
});
