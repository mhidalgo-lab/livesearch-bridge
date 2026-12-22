// SPDX-License-Identifier: Apache-2.0
// Writes, wave 2 (P8-07): search rules. A rule is created disabled, or enabled with a start in the future; only a
// disabled rule can be deleted; the default rule is never changed (ADR-0021). Fields a tool does not set are passed
// through as they were read, by spreading the item.
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, LbError } from '../../errors.ts';
import type { AdminScope } from '../../livesearch/scope.ts';
import type { ToolDefinition } from '../../tool.ts';
import { defineWriteTool } from '../../writes/define.ts';
import { readTarget } from '../../writes/state.ts';
import { CHANGE_TTL_MS, type ChangePlan, type TargetState, type WriteItem } from '../../writes/types.ts';
import { parseRuleTime, scheduleState } from '../admin/rule-judge.ts';
import { itemIdArg, newItemId, writeText } from './args.ts';
import {
  actionsArg,
  checkActions,
  eventsOf,
  invalid,
  type Lookup,
  livePreview,
  mergeEvents,
  type RuleEvent,
  toEvent,
} from './rule-parts.ts';

const TARGET = { kind: 'search-rules' } as const;
const MAX_CONDITIONS = 10;
const MAX_PREVIEW_PHRASES = 2;
const DAY_MS = 86_400_000;

const nameArg = writeText(128).describe('Rule name.');
const descriptionArg = writeText(512).describe('What the rule is for.');
const conditionsArg = z
  .array(
    z.object({ type: z.enum(['contains', 'equals', 'starts_with', 'ends_with']), value: writeText(128) }),
  )
  .min(1)
  .max(MAX_CONDITIONS)
  .describe('Tests on the search phrase, e.g. [{"type":"contains","value":"lamp"}].');
const matchArg = z.enum(['any', 'all']).describe('any: one condition is enough. all: every one.');
const fromArg = z.string().max(40).describe('Schedule start, ISO date or date-time (UTC); needs to.');
const toArg = z.string().max(40).describe('Schedule end; a date includes that day.');

type Condition = { type: string; value: string };

const conditionGroup = (match: 'any' | 'all', conditions: readonly Condition[]) => ({
  joinOperator: match === 'any' ? 'OR' : 'AND',
  queryConditions: conditions.map((c) => ({ type: c.type.toUpperCase(), value: c.value })),
});

function timeframe(from: string | undefined, to: string | undefined, now: number) {
  if (from === undefined && to === undefined) return undefined;
  if (from === undefined || to === undefined) throw invalid('A schedule needs both from and to.');
  const start = parseRuleTime(from);
  const end = parseRuleTime(to);
  if (start === undefined || end === undefined)
    throw invalid('from and to must be ISO dates such as 2027-03-01 or 2027-03-01T08:00Z.');
  const last = end.dateOnly ? end.ms + DAY_MS - 1 : end.ms;
  if (start.ms >= last) throw invalid('from must be before to.');
  if (last <= now) throw invalid('This schedule is already over.');
  return { start: new Date(start.ms).toISOString(), end: new Date(last).toISOString() };
}

function find(state: TargetState, id: string): WriteItem {
  const rule = state.items.find((r) => r['id'] === id);
  if (rule === undefined)
    throw new LbError(ErrorCode.NotFound, 'There is no search rule with that id in this scope.', {
      hint: 'list_merchandising_rules shows the ids.',
    });
  if (rule['ruleType'] === 'DEFAULT_RULE')
    throw new LbError(ErrorCode.WriteRefused, 'The default rule is never changed by this server.', {
      hint: 'Change it in the Commerce admin.',
    });
  return rule;
}

const conditionsOf = (rule: WriteItem): Condition[] =>
  (rule['queryConditionGroup'] as { queryConditions?: Condition[] } | undefined)?.queryConditions ?? [];

/** The preview of a rule: a search for each of its first condition values. */
async function preview(
  ctx: ToolContext,
  scope: AdminScope,
  rule: WriteItem,
  now: readonly RuleEvent[],
  then: readonly RuleEvent[],
): Promise<Pick<ChangePlan, 'preview' | 'notes'>> {
  const conditions = conditionsOf(rule);
  const values = new Map<string, string>();
  for (const c of conditions) {
    const value = String(c.value ?? '').trim();
    if (value !== '' && !values.has(value.toLowerCase())) values.set(value.toLowerCase(), value);
  }
  const lookups: Lookup[] = [...values.values()]
    .slice(0, MAX_PREVIEW_PHRASES)
    .map((phrase) => ({ label: phrase, phrase, filter: [], sort: [] }));
  const result = await livePreview(ctx, scope, lookups, now, then);
  const notes = [...result.notes];
  if (lookups.length === 0) notes.push('No condition value to search for, so there is no preview.');
  if (values.size > MAX_PREVIEW_PHRASES)
    notes.push(`Only the first ${MAX_PREVIEW_PHRASES} condition values were searched.`);
  if (conditions.some((c) => c.type !== 'EQUALS'))
    notes.push(
      'Each condition value was searched as it is; other phrases that match may show other results.',
    );
  return { ...(result.preview === undefined ? {} : { preview: result.preview }), notes };
}

export const createSearchRule: ToolDefinition = defineWriteTool({
  name: 'create_search_rule',
  title: 'Create a search rule',
  description:
    'Propose a new merchandising rule for search phrases: pin, boost, bury or hide SKUs. It is saved disabled, or with scheduled it goes live by itself at from. A person must approve it; you cannot. The preview searches the condition values today. Check list_merchandising_rules for an existing rule first; enable with set_search_rule_status. Cold call: up to 6 Live Search requests. Not paged.',
  kind: 'write',
  // queryRules (1) + one search per previewed condition value.
  planCost: 1 + MAX_PREVIEW_PHRASES,
  input: {
    name: nameArg,
    description: descriptionArg.optional(),
    conditions: conditionsArg,
    match: matchArg.default('all'),
    actions: actionsArg('One per SKU.').min(1),
    from: fromArg.optional(),
    to: toArg.optional(),
    scheduled: z.boolean().default(false).describe('true: enabled, live from from (in the future).'),
  },
  async plan(args, ctx, scope) {
    checkActions(args.actions);
    const now = ctx.clock.now();
    const frame = timeframe(args.from, args.to, now);
    if (args.scheduled && (frame === undefined || Date.parse(frame.start) <= now + CHANGE_TTL_MS))
      throw invalid(
        'scheduled needs from more than 30 minutes ahead (the time a person has to approve), and to.',
        'Without scheduled the rule is saved disabled; set_search_rule_status enables it.',
      );
    const state = await readTarget(ctx, scope, TARGET);
    const id = newItemId(ctx);
    const after: WriteItem = {
      id,
      name: args.name,
      ...(args.description === undefined ? {} : { description: args.description }),
      queryConditionGroup: conditionGroup(args.match, args.conditions),
      events: args.actions.map((a) => toEvent(a, undefined)),
      ...(frame === undefined ? {} : { timeframe: frame }),
      status: args.scheduled ? 'ACTIVE' : 'INACTIVE',
      preview: false,
      rankingType: 'NONE',
      ruleType: 'SEARCH_QUERY',
    };
    return {
      target: TARGET,
      itemId: id,
      before: null,
      after,
      baseHash: state.hash,
      live: false,
      warnings:
        args.scheduled && frame !== undefined
          ? [`Scheduled: this rule goes live by itself at ${frame.start}, with no further approval.`]
          : [],
      ...(await preview(ctx, scope, after, [], eventsOf(after))),
    };
  },
});

export const updateSearchRule: ToolDefinition = defineWriteTool({
  name: 'update_search_rule',
  title: 'Update a search rule',
  description:
    'Propose edits to one search rule by id. Only given fields change: conditions is replaced whole, actions sets the action of the SKUs named, remove_skus drops actions. Its ranking strategy is kept. A person must approve; you cannot; an enabled rule changes for shoppers at once. get_merchandising_rule shows it now; set_search_rule_status enables or disables. Cold call: up to 6 Live Search requests. Not paged.',
  kind: 'destructive',
  planCost: 1 + MAX_PREVIEW_PHRASES,
  input: {
    id: itemIdArg('search rule'),
    name: nameArg.optional(),
    description: descriptionArg.optional(),
    conditions: conditionsArg.optional(),
    match: matchArg.optional(),
    actions: actionsArg('Actions to add or change.').default([]),
    remove_skus: z.array(z.string().min(1).max(128)).max(100).default([]).describe('SKUs whose actions go.'),
    from: fromArg.optional(),
    to: toArg.optional(),
    clear_schedule: z.boolean().default(false).describe('true: remove the schedule.'),
  },
  async plan(args, ctx, scope) {
    checkActions(args.actions);
    const now = ctx.clock.now();
    const frame = timeframe(args.from, args.to, now);
    if (args.clear_schedule && frame !== undefined)
      throw invalid('Use clear_schedule or from and to, not both.');
    const state = await readTarget(ctx, scope, TARGET);
    const before = find(state, args.id);
    const events = mergeEvents(eventsOf(before), args.actions, args.remove_skus);
    if (events.length === 0 && (before['rankingType'] ?? 'NONE') === 'NONE')
      throw invalid(
        'This would leave a rule that does nothing.',
        'Disable it with set_search_rule_status, then delete_search_rule.',
      );
    const group = before['queryConditionGroup'] as Record<string, unknown> | undefined;
    const match = args.match ?? (group?.['joinOperator'] === 'OR' ? 'any' : 'all');
    const { timeframe: oldFrame, ...rest } = before;
    const kept = args.clear_schedule ? undefined : (frame ?? oldFrame);
    const after: WriteItem = {
      ...rest,
      ...(args.name === undefined ? {} : { name: args.name }),
      ...(args.description === undefined ? {} : { description: args.description }),
      ...(args.conditions === undefined && args.match === undefined
        ? {}
        : {
            queryConditionGroup: {
              ...group,
              ...conditionGroup(match, args.conditions ?? []),
              ...(args.conditions === undefined ? { queryConditions: conditionsOf(before) } : {}),
            },
          }),
      ...(args.actions.length === 0 && args.remove_skus.length === 0 ? {} : { events }),
      ...(kept === undefined ? {} : { timeframe: kept }),
    };
    const active = before['status'] === 'ACTIVE';
    return {
      target: TARGET,
      itemId: args.id,
      before,
      after,
      baseHash: state.hash,
      live: active,
      warnings:
        active && frame !== undefined && Date.parse(frame.start) > now
          ? ['The new schedule has not started, so the rule stops applying until it does.']
          : [],
      ...(await preview(ctx, scope, after, active ? eventsOf(before) : [], eventsOf(after))),
    };
  },
});

export const setSearchRuleStatus: ToolDefinition = defineWriteTool({
  name: 'set_search_rule_status',
  title: 'Enable or disable a search rule',
  description:
    'Propose enabling (status active) or disabling (inactive) one search rule by id. Enabling makes it live for shoppers; disabling is the first step before delete_search_rule. A person must approve; you cannot. The preview searches its condition values today. list_merchandising_rules shows ids and status. Cold call: up to 6 Live Search requests. Not paged.',
  kind: 'destructive',
  planCost: 1 + MAX_PREVIEW_PHRASES,
  input: {
    id: itemIdArg('search rule'),
    status: z.enum(['active', 'inactive']).describe('active: enable. inactive: disable.'),
  },
  async plan(args, ctx, scope) {
    const state = await readTarget(ctx, scope, TARGET);
    const before = find(state, args.id);
    const status = args.status === 'active' ? 'ACTIVE' : 'INACTIVE';
    const plan = {
      target: TARGET,
      itemId: args.id,
      before,
      after: { ...before, status },
      baseHash: state.hash,
      live: status === 'ACTIVE' || before['status'] === 'ACTIVE',
    };
    // Nothing to search for when nothing changes; the pipeline says so.
    if (before['status'] === status) return plan;
    const warnings: string[] = [];
    if (status === 'ACTIVE') {
      const frame = before['timeframe'] as { start?: string; end?: string } | undefined;
      const schedule = scheduleState(frame, ctx.clock.now());
      if (schedule === 'before_start')
        warnings.push(
          'Its schedule has not started: it takes effect at its start, with no further approval.',
        );
      if (schedule === 'ended')
        warnings.push('Its schedule is over, so enabling it has no effect on shoppers.');
      if (schedule === 'unknown')
        warnings.push('Its schedule could not be read, so when it takes effect is not known.');
    }
    const events = eventsOf(before);
    return {
      ...plan,
      warnings,
      ...(await preview(
        ctx,
        scope,
        before,
        status === 'ACTIVE' ? [] : events,
        status === 'ACTIVE' ? events : [],
      )),
    };
  },
});

export const deleteSearchRule: ToolDefinition = defineWriteTool({
  name: 'delete_search_rule',
  title: 'Delete a search rule',
  description:
    'Propose removing one disabled search rule for good, by id. An enabled rule is refused: disable it with set_search_rule_status first, which is its own approval. A person must approve the deletion; you cannot. undo_change can propose bringing the rule back. Not paged.',
  kind: 'destructive',
  planCost: 1,
  input: { id: itemIdArg('search rule') },
  async plan(args, ctx, scope) {
    const state = await readTarget(ctx, scope, TARGET);
    const before = find(state, args.id);
    if (before['status'] !== 'INACTIVE')
      throw new LbError(ErrorCode.WriteRefused, 'Only a disabled rule can be deleted.', {
        hint: 'Disable it with set_search_rule_status (status inactive), have that approved, then delete it.',
      });
    return { target: TARGET, itemId: args.id, before, after: null, baseHash: state.hash, live: false };
  },
});
