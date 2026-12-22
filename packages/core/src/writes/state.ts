// SPDX-License-Identifier: Apache-2.0
// Reading a target strictly, and the state after a change (ADR-0021). Upstream replaces whole lists, so a list that
// cannot be sent back exactly is never written: every doubt here is a refusal.
import type { ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { queryAdmin } from '../graphql/admin-client.ts';
import { defineDocument } from '../graphql/document.ts';
import type { AdminScope } from '../livesearch/scope.ts';
import type { ChangePlan, ChangeTarget, TargetState, WriteItem } from './types.ts';

type Raw = Record<string, unknown>;

const SYNONYMS = defineDocument<
  { synonyms: { synonymsGroups: Array<Raw | null> | null } | null },
  Record<string, never>
>('query LbWriteReadSynonyms { synonyms { synonymsGroups { id type anchor terms } } }', { api: 'admin' });

const EVENTS = 'events { action { type slot } targetType targetValue notes }';

const SEARCH_RULES = defineDocument<
  {
    queryRules: { queryRules: Array<Raw | null> | null } | null;
    defaultQueryRule: { defaultQueryRule: { id: string | null } | null } | null;
  },
  Record<string, never>
>(
  `query LbWriteReadSearchRules {
  queryRules {
    queryRules {
      id name description
      queryConditionGroup { joinOperator queryConditions { type value } }
      ${EVENTS}
      timeframe { start end }
      status preview rankingType trendingWindow ruleType rankingBoost
    }
  }
  defaultQueryRule { defaultQueryRule { id } }
}`,
  { api: 'admin' },
);

const CATEGORY_RULE = defineDocument<{ categoryRuleDetail: Raw | null }, { path: string }>(
  `query LbWriteReadCategoryRule($path: String) {
  categoryRuleDetail(path: $path) {
    ruleId categoryId path rankingType trendingWindow applyToSubcategories parentRuleId rankingBoost
    ${EVENTS}
  }
}`,
  { api: 'admin' },
);

const refuse = (message: string, hint: string): LbError =>
  new LbError(ErrorCode.WriteRefused, message, { hint });
const unreadable = (): LbError =>
  refuse(
    'The current state could not be read completely, so nothing was written.',
    'A write sends the whole list back, so an incomplete read could delete something. Try again; if it stays, make this change in the Commerce admin.',
  );

/** A copy without null and undefined fields, at any depth. A null list entry is a refusal, not a gap. */
function compact(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.some((v) => v === null || v === undefined)) throw unreadable();
    return value.map(compact);
  }
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => [k, compact(v)]),
    );
  return value;
}

function items(list: Array<Raw | null> | null | undefined): Raw[] {
  if (!Array.isArray(list)) throw unreadable();
  const out = compact(list) as Raw[];
  const ids = new Set<unknown>();
  for (const item of out) {
    if (typeof item['id'] !== 'string' || item['id'] === '' || ids.has(item['id'])) throw unreadable();
    ids.add(item['id']);
  }
  return out;
}

/** Reads a target for a write: complete, uncached, and refused when it could not be sent back exactly. */
export async function readTarget(
  ctx: ToolContext,
  scope: AdminScope,
  target: ChangeTarget,
): Promise<TargetState> {
  let list: WriteItem[];
  if (target.kind === 'synonyms') {
    const { data, warnings } = await queryAdmin(ctx, scope, SYNONYMS, {}, { cache: false });
    if (warnings.length > 0) throw unreadable();
    list = items(data.synonyms?.synonymsGroups).map((g) => {
      if (typeof g['type'] !== 'string' || !Array.isArray(g['terms'])) throw unreadable();
      return { ...g, anchor: g['anchor'] ?? '' };
    });
  } else if (target.kind === 'search-rules') {
    const { data, warnings } = await queryAdmin(ctx, scope, SEARCH_RULES, {}, { cache: false });
    if (warnings.length > 0) throw unreadable();
    list = items(data.queryRules?.queryRules).map((r) => {
      // A rule without a schedule may read as one with two nulls; sent back as `{}` the whole list would be refused.
      const frame = r['timeframe'] as Raw | undefined;
      if (frame === undefined || Object.keys(frame).length > 0) return r;
      const { timeframe: _empty, ...rest } = r;
      return rest;
    });
    if (list.some((r) => typeof r['name'] !== 'string' || typeof r['status'] !== 'string'))
      throw unreadable();
    const fallback = data.defaultQueryRule?.defaultQueryRule;
    if (fallback != null && !list.some((r) => r['id'] === fallback.id))
      throw refuse(
        'This store view has a default rule that the rule list does not show, so search rules cannot be written safely.',
        'Saving a rule replaces the whole list, which might drop the default rule. Make this change in the Commerce admin.',
      );
  } else {
    const { data, warnings } = await queryAdmin(
      ctx,
      scope,
      CATEGORY_RULE,
      { path: target.path },
      { cache: false },
    );
    if (warnings.length > 0) throw unreadable();
    const raw = data.categoryRuleDetail;
    list = [];
    if (raw !== null && raw !== undefined && typeof raw['ruleId'] === 'string' && raw['ruleId'] !== '') {
      if (raw['categoryId'] !== target.categoryId) throw unreadable();
      if (raw['parentRuleId'] || raw['applyToSubcategories'] === true)
        throw refuse(
          'This category rule also covers subcategories or comes from a parent category; it is read-only here.',
          'What a write does to the categories below is not known, so it could not be undone. Change it in the Commerce admin.',
        );
      const { path: _path, parentRuleId: _parent, ...rest } = compact(raw) as Raw;
      list = [{ ...rest, applyToSubcategories: false, preview: false }];
    }
  }
  return { items: list, hash: await hashState(target, list) };
}

const isoOf = (v: unknown): unknown => {
  const at = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isNaN(at) ? v : new Date(at).toISOString();
};

/**
 * An item as it compares: the service fills defaults in on a write (`slot: -1`, `notes: ""`, a boost and a trending
 * window nobody asked for), so a value that means "not set" is left out.
 */
function canonical(target: ChangeTarget, item: WriteItem): unknown {
  const c = compact(item) as Raw;
  if (target.kind === 'synonyms')
    return {
      id: c['id'],
      type: c['type'],
      anchor: c['anchor'] ?? '',
      terms: [...((c['terms'] as string[]) ?? [])].sort(),
    };
  const events = ((c['events'] as Raw[]) ?? []).map((e) => {
    const action = (e['action'] ?? {}) as Raw;
    const slot = action['slot'];
    return {
      type: action['type'],
      ...(typeof slot === 'number' && slot > 0 ? { slot } : {}),
      targetType: e['targetType'],
      targetValue: e['targetValue'],
      notes: e['notes'] ?? '',
    };
  });
  const ranking = c['rankingType'] ?? 'NONE';
  const rank = {
    ranking,
    ...(ranking === 'NONE' ? {} : { boost: c['rankingBoost'] }),
    ...(ranking === 'TRENDING' ? { window: c['trendingWindow'] } : {}),
  };
  if (target.kind === 'category-rule')
    return { categoryId: c['categoryId'], sub: c['applyToSubcategories'] === true, events, ...rank };
  const frame = c['timeframe'] as Raw | undefined;
  const group = c['queryConditionGroup'] as Raw | undefined;
  return {
    id: c['id'],
    name: c['name'],
    description: c['description'] ?? '',
    status: c['status'],
    preview: c['preview'] === true,
    ruleType: c['ruleType'] ?? 'SEARCH_QUERY',
    join: group?.['joinOperator'],
    conditions: ((group?.['queryConditions'] as Raw[]) ?? []).map((x) => [x['type'], x['value']]),
    ...(frame && (frame['start'] || frame['end'])
      ? { start: isoOf(frame['start']), end: isoOf(frame['end']) }
      : {}),
    events,
    ...rank,
  };
}

export const sameItem = (target: ChangeTarget, a: WriteItem | null, b: WriteItem | null): boolean =>
  a === null || b === null
    ? a === b
    : JSON.stringify(canonical(target, a)) === JSON.stringify(canonical(target, b));

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The order of a list means nothing upstream, so it does not count. */
export async function hashState(target: ChangeTarget, list: readonly WriteItem[]): Promise<string> {
  return sha256Hex(
    JSON.stringify([target.kind, ...list.map((i) => JSON.stringify(canonical(target, i))).sort()]),
  );
}

export const itemKey = (target: ChangeTarget, item: WriteItem): unknown =>
  target.kind === 'category-rule' ? item['categoryId'] : item['id'];

/** The list with the one item of a change replaced, added or removed. Every other item is passed through as read. */
export function applyItem(
  state: Pick<TargetState, 'items'>,
  change: Pick<ChangePlan, 'target' | 'itemId' | 'before' | 'after'>,
): WriteItem[] {
  const { target, itemId, before, after } = change;
  const at = state.items.findIndex((i) => itemKey(target, i) === itemId);
  if (!sameItem(target, at < 0 ? null : (state.items[at] as WriteItem), before))
    throw new LbError(ErrorCode.Conflict, 'This item is no longer as it was when the change was proposed.', {
      hint: 'Read it again and propose the change again.',
    });
  if (after !== null && itemKey(target, after) !== itemId)
    throw new LbError(ErrorCode.Internal, 'A change must keep the id of its item.');
  const out = [...state.items];
  if (at < 0) {
    if (after !== null) out.push(after);
  } else if (after === null) out.splice(at, 1);
  else out[at] = after;
  return out;
}
