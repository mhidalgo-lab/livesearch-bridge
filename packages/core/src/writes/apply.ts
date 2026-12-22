// SPDX-License-Identifier: Apache-2.0
// Applying an approved change (ADR-0021): claim, read again, send once, read back. Both ways to approve end here.
import type { ToolContext } from '../context.ts';
import { ErrorCode, isLbError, LbError } from '../errors.ts';
import { issueTicket, mutateAdmin, type WriteTicket, wasSent } from '../graphql/admin-write-client.ts';
import { defineMutation } from '../graphql/document.ts';
import { type AdminScope, requireWriteScope, writeKey } from '../livesearch/scope.ts';
import { applyItem, hashState, readTarget } from './state.ts';
import type { ApprovalVia, ChangeRecord, ClaimResult, WriteHost, WriteItem } from './types.ts';

const SAVE_SYNONYMS = defineMutation<{ items: readonly WriteItem[] }>(
  'mutation LbSaveSynonyms($items: [SynonymsInput!]!) { synonyms(synonyms: $items) { message } }',
);
const SAVE_SEARCH_RULES = defineMutation<{ items: readonly WriteItem[] }>(
  'mutation LbSaveSearchRules($items: [QueryRuleInput!]!) { queryRules(queryRules: $items) { message } }',
);
const SAVE_CATEGORY_RULE = defineMutation<{ rule: WriteItem }>(
  'mutation LbSaveCategoryRule($rule: CategoryRuleInput!) { categoryRule(categoryRule: $rule) { message } }',
);
const DELETE_CATEGORY_RULE = defineMutation<{ categoryId: string }>(
  'mutation LbDeleteCategoryRule($categoryId: String) { deleteCategoryRule(categoryId: $categoryId) { message } }',
);

/** Upstream requests one `applyChange` makes at most: read, write, read back. */
export const APPLY_COST = 3;

const CLAIM_ERRORS: Record<Exclude<ClaimResult, 'ok'>, () => LbError> = {
  not_pending: () =>
    new LbError(ErrorCode.ApprovalInvalid, 'This change is not waiting for approval any more.', {
      hint: 'It was already approved, rejected or replaced. list_changes shows its state.',
    }),
  expired: () =>
    new LbError(ErrorCode.ApprovalInvalid, 'This change expired before it was approved.', {
      hint: 'Propose it again; a change waits 30 minutes.',
    }),
  rate_limited: () =>
    new LbError(ErrorCode.WriteLimit, 'This server reached its limit of writes per hour.', {
      hint: 'Nothing was written. Approve it later, or raise LB_WRITES_PER_HOUR.',
    }),
  busy: () =>
    new LbError(ErrorCode.Conflict, 'Another change of the same list is being applied right now.', {
      hint: 'Nothing was written. Try again in a moment.',
    }),
};

async function send(
  ctx: ToolContext,
  scope: AdminScope,
  change: ChangeRecord,
  items: readonly WriteItem[],
  ticket: WriteTicket,
): Promise<void> {
  const { target } = change;
  if (target.kind === 'synonyms') return mutateAdmin(ctx, scope, SAVE_SYNONYMS, { items }, ticket);
  if (target.kind === 'search-rules') return mutateAdmin(ctx, scope, SAVE_SEARCH_RULES, { items }, ticket);
  const rule = items[0];
  return rule === undefined
    ? mutateAdmin(ctx, scope, DELETE_CATEGORY_RULE, { categoryId: target.categoryId }, ticket)
    : mutateAdmin(ctx, scope, SAVE_CATEGORY_RULE, { rule }, ticket);
}

/** Answers that say the write was not taken. */
const REFUSALS: ReadonlySet<string> = new Set([
  ErrorCode.UpstreamRejected,
  ErrorCode.UpstreamAuth,
  ErrorCode.UpstreamForbidden,
  ErrorCode.UpstreamRateLimited,
]);

export interface ApplyResult {
  readonly status: 'applied' | 'failed' | 'unknown';
  /** `ok` or an `LB_*` code. */
  readonly outcome: string;
}

/**
 * Applies a stored change that a person just approved. The caller has authorized them for this workspace and scope;
 * the rules about who may approve which change are checked here, for every host.
 */
export async function applyChange(
  ctx: ToolContext,
  host: WriteHost,
  change: ChangeRecord,
  approval: { readonly by: string; readonly via: ApprovalVia; readonly nonceHash?: string },
): Promise<ApplyResult> {
  if (change.workspaceId !== host.workspaceId)
    throw new LbError(ErrorCode.NotFound, 'There is no change with that id.');
  if (approval.via === 'elicitation') {
    if (
      !host.prompts ||
      host.policy !== 'requester' ||
      approval.by !== change.requesterId ||
      approval.nonceHash === undefined
    )
      throw new LbError(ErrorCode.ApprovalInvalid, 'This change cannot be approved from here.', {
        hint: 'It needs its approval page.',
      });
  } else if (host.policy === 'second-person' && approval.by === change.requesterId)
    throw new LbError(
      ErrorCode.ApprovalInvalid,
      'This workspace needs a second person to approve a change.',
      {
        hint: 'Ask someone else with the writes group to open the approval page.',
      },
    );
  const scope = requireWriteScope(ctx.scopes.get(change.scopeName), change.tool);
  if (writeKey(scope) !== change.writeKey)
    throw new LbError(ErrorCode.Conflict, `Scope "${scope.name}" points at another store view now.`, {
      hint: 'Nothing was written. Propose the change again.',
    });

  const claimed = await host.store.claim({
    id: change.id,
    by: approval.by,
    via: approval.via,
    now: ctx.clock.now(),
    perHour: host.perHour,
    ...(approval.nonceHash === undefined ? {} : { nonceHash: approval.nonceHash }),
  });
  if (claimed !== 'ok') throw CLAIM_ERRORS[claimed]();

  // From here on the change is finished whatever happens, so a later claim of the target is never blocked by it.
  const finish = async (status: ApplyResult['status'], outcome: string): Promise<ApplyResult> => {
    await host.store.finish({ id: change.id, status, outcome, now: ctx.clock.now() });
    return { status, outcome };
  };
  let expected: string;
  let next: WriteItem[];
  try {
    const state = await readTarget(ctx, scope, change.target);
    if (state.hash !== change.baseHash)
      throw new LbError(ErrorCode.Conflict, 'Somebody changed this list after the change was proposed.', {
        hint: 'Nothing was written. Look at the current state and propose the change again.',
      });
    next = applyItem(state, change);
    expected = await hashState(change.target, next);
  } catch (error) {
    await finish('failed', isLbError(error) ? error.code : ErrorCode.Internal);
    throw error;
  }

  const ticket = issueTicket(change.id);
  let failure: unknown;
  try {
    await send(ctx, scope, change, next, ticket);
  } catch (error) {
    failure = error;
  }
  const code = failure === undefined ? 'ok' : isLbError(failure) ? failure.code : ErrorCode.Internal;
  if (failure !== undefined && !wasSent(ticket)) return finish('failed', code);
  let now: string | undefined;
  try {
    now = (await readTarget(ctx, scope, change.target)).hash;
  } catch {
    // The outcome stays unconfirmed.
  }
  if (now === expected) return finish('applied', 'ok');
  // Unchanged after a definite refusal: it failed. After anything else (a timeout, a lost connection, a server error, an
  // answer that could not be read) the write may still arrive, and after an `OK` it should have: those are unknown.
  return REFUSALS.has(code) && now === change.baseHash
    ? finish('failed', code)
    : finish('unknown', code === 'ok' ? ErrorCode.Conflict : code);
}
