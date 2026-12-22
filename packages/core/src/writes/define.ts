// SPDX-License-Identifier: Apache-2.0
// `defineWriteTool` (ADR-0021): a tool gives a plan; proposing, approval and applying are the same code for all of them.
import { z } from 'zod';
import type { ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { type AdminScope, describeScope, requireWriteScope, writeKey } from '../livesearch/scope.ts';
import { type RowsBlock, shapeResult } from '../output/result.ts';
import type { InputSchema, ToolDefinition, ToolOutput } from '../tool.ts';
import { scopeArg } from '../tools/common.ts';
import { APPLY_COST, type ApplyResult, applyChange } from './apply.ts';
import {
  approvalMessage,
  changeTitle,
  diffRows,
  LIVE_TEXT,
  MAX_ELICITATION_CHARS,
  NOT_LIVE_TEXT,
} from './describe.ts';
import { sameItem, sha256Hex } from './state.ts';
import {
  CHANGE_TTL_MS,
  type ChangePlan,
  type ChangeRecord,
  MAX_PENDING_CHANGES,
  statusAt,
  type WriteHost,
} from './types.ts';

const writeShape = {
  scope: scopeArg,
  dry_run: z
    .boolean()
    .default(false)
    .describe('true: show what would change and stop, without asking anyone to approve.'),
};

type WriteInput<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;

export interface WriteToolSpec<S extends z.ZodRawShape> {
  readonly name: string;
  readonly title: string;
  /** Must say that a person approves (checked by the registry). */
  readonly description: string;
  /** `write` adds something; `destructive` changes or removes what is there. */
  readonly kind: 'write' | 'destructive';
  /** Upstream requests `plan` makes at most; the pipeline adds its own. */
  readonly planCost: number;
  readonly input: S;
  /** The scope, when it does not come from the `scope` argument (undo). */
  readonly scopeName?: (args: WriteInput<S>, ctx: ToolContext, host: WriteHost) => Promise<string>;
  /** Reads and computes. It has no way to write. */
  readonly plan: (
    args: WriteInput<S>,
    ctx: ToolContext,
    scope: AdminScope,
    host: WriteHost,
  ) => Promise<ChangePlan>;
}

const MADE = new WeakSet<object>();
/** True only for tools `defineWriteTool` made: the registry accepts no other tool that writes. */
export const isWriteTool = (def: unknown): boolean =>
  typeof def === 'object' && def !== null && MADE.has(def);

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export function requireWriteHost(ctx: ToolContext): WriteHost {
  if (ctx.writes === undefined)
    throw new LbError(ErrorCode.WriteRefused, 'Writes are off on this server.', {
      hint: 'Set LB_WRITES=on (stdio), or have an owner turn on writes for the workspace.',
    });
  return ctx.writes;
}

const storeViewOf = (scope: AdminScope): string =>
  `${scope.environment} data space ${scope.environmentId}, store view ${scope.storeViewCode}`;

/** The change as rows: the same diff the person sees. */
export function changeBlocks(
  change: Pick<ChangeRecord, 'target' | 'before' | 'after' | 'preview'>,
): RowsBlock[] {
  return [
    {
      source: 'proposed change',
      rows: diffRows(change).map((r) => ({ ...r })),
      columns: ['field', 'before', 'after'],
    },
    ...(change.preview === null
      ? []
      : [{ source: change.preview.title, rows: change.preview.rows, columns: change.preview.columns }]),
  ];
}

export function appliedOutput(ctx: ToolContext, change: ChangeRecord, result: ApplyResult): ToolOutput {
  const summary = {
    applied: `Approved and applied: ${changeTitle(change)} in scope "${change.scopeName}".`,
    failed: `Approved, but nothing was changed: the service refused the write (${result.outcome}).`,
    unknown: `Approved and sent, but the result could not be confirmed (${result.outcome}). Do not repeat it before checking the current state.`,
  }[result.status];
  return shapeResult(ctx, {
    summary,
    notes: [
      ...(result.status === 'applied'
        ? [`To take it back, call undo_change with id ${change.id}; that needs approval too.`]
        : []),
      ...(result.status === 'applied' && change.live
        ? ['Search results may take a few minutes to show it.']
        : []),
    ],
    blocks: changeBlocks(change),
    structured: { change_id: change.id, status: result.status, outcome: result.outcome },
  });
}

/** Reads the change an approval names; every mismatch is the same refusal. */
async function answeredChange(
  ctx: ToolContext,
  host: WriteHost,
  tool: string,
): Promise<{ change: ChangeRecord; nonceHash: string }> {
  const invalid = () =>
    new LbError(ErrorCode.ApprovalInvalid, 'This approval does not match a change that is waiting for it.', {
      hint: 'Nothing was written. Propose the change again.',
    });
  const m = /^(chg_[0-9a-f]{32})\.([0-9a-f]{32})$/.exec(ctx.interaction?.state ?? '');
  if (!m) throw invalid();
  const change = await host.store.get(m[1] as string);
  const nonceHash = await sha256Hex(m[2] as string);
  if (
    change === undefined ||
    change.tool !== tool ||
    change.requesterId !== host.actor ||
    change.workspaceId !== host.workspaceId ||
    change.nonceHash !== nonceHash
  )
    throw invalid();
  return { change, nonceHash };
}

export function defineWriteTool<S extends z.ZodRawShape>(spec: WriteToolSpec<S>): ToolDefinition {
  const inputSchema = z.object({ ...spec.input, ...writeShape }) as unknown as InputSchema;

  const handler = async (input: unknown, ctx: ToolContext): Promise<ToolOutput> => {
    const args = input as WriteInput<S>;
    const { scope: scopeInput, dry_run: dryRun } = input as { scope?: string; dry_run: boolean };
    const host = requireWriteHost(ctx);

    // A later round of an elicitation: the stored change decides, not the arguments the client sent again.
    if (ctx.interaction?.answer !== undefined) {
      const { change, nonceHash } = await answeredChange(ctx, host, spec.name);
      if (ctx.interaction.answer === 'reject') {
        const rejected = await host.store.reject({ id: change.id, by: host.actor, now: ctx.clock.now() });
        if (!rejected) {
          // It was decided elsewhere (its page) while this prompt was open, or it expired.
          const current = (await host.store.get(change.id)) ?? change;
          const status = statusAt(current, ctx.clock.now());
          return shapeResult(ctx, {
            summary: `Not approved here, but this change is already ${status}. Look at it with list_changes before doing anything else.`,
            structured: { change_id: change.id, status, outcome: current.outcome ?? '' },
          });
        }
        return shapeResult(ctx, {
          summary: 'Not approved: nothing was changed. Do not propose it again unless the person asks.',
          structured: { change_id: change.id, status: 'rejected' },
        });
      }
      const result = await applyChange(ctx, host, change, {
        by: host.actor,
        via: 'elicitation',
        nonceHash,
      });
      return appliedOutput(ctx, change, result);
    }

    const scopeName = await spec.scopeName?.(args, ctx, host);
    const scope = requireWriteScope(ctx.scopes.get(scopeName ?? scopeInput), spec.name);
    const plan = await spec.plan(args, ctx, scope, host);
    const now = ctx.clock.now();
    const nonce = hex(ctx.random.bytes(16));
    const draft: ChangeRecord = {
      id: `chg_${hex(ctx.random.bytes(16))}`,
      createdAt: now,
      expiresAt: now + CHANGE_TTL_MS,
      status: 'pending',
      requesterId: host.actor,
      workspaceId: host.workspaceId,
      scopeName: scope.name,
      writeKey: writeKey(scope),
      tool: spec.name,
      target: plan.target,
      itemId: plan.itemId,
      before: plan.before,
      after: plan.after,
      baseHash: plan.baseHash,
      live: plan.live,
      warnings: plan.warnings ?? [],
      preview: plan.preview ?? null,
      undoOf: plan.undoOf ?? null,
      nonceHash: null,
      decidedBy: null,
      decidedAt: null,
      via: null,
      finishedAt: null,
      outcome: null,
    };
    const base = {
      notes: [plan.live ? LIVE_TEXT : NOT_LIVE_TEXT, ...draft.warnings, ...(plan.notes ?? [])],
      blocks: changeBlocks(draft),
    };
    const structured = (status: string, extra: Record<string, unknown> = {}) => ({
      scope: describeScope(scope),
      status,
      live: plan.live,
      changes: diffRows(draft),
      ...extra,
    });

    if (sameItem(plan.target, plan.before, plan.after))
      return shapeResult(ctx, {
        summary: 'Nothing to change: the item is already as asked.',
        structured: { scope: describeScope(scope), status: 'no_change' },
      });
    // What a person cannot see they cannot approve.
    if (diffRows(draft).length === 0)
      throw new LbError(ErrorCode.WriteRefused, 'This change has a difference that cannot be shown.', {
        hint: 'Make it in the Commerce admin.',
      });
    if (dryRun)
      return shapeResult(ctx, {
        summary: `Dry run: ${changeTitle(draft)} in scope "${scope.name}". Nothing was changed or proposed.`,
        ...base,
        structured: structured('dry_run'),
      });

    const message = approvalMessage(draft, storeViewOf(scope));
    const elicit =
      ctx.interaction?.canElicit === true &&
      host.prompts &&
      host.policy === 'requester' &&
      message.length <= MAX_ELICITATION_CHARS;
    if (!elicit && host.pageUrl === undefined)
      return shapeResult(ctx, {
        summary: `Preview only: ${changeTitle(draft)} in scope "${scope.name}". Nothing was changed.`,
        ...base,
        notes: [
          !host.prompts
            ? 'Changes are approved in the panel, and this server has none configured, so the change cannot be applied from here. An owner can set up the panel, or allow approval in the MCP client for this workspace.'
            : ctx.interaction?.canElicit === true
              ? 'This change is too long to be shown whole in an approval prompt, so it cannot be approved from here. Split it, or make it in the Commerce admin.'
              : 'This MCP client cannot ask a person for approval (it has no elicitation), so the change cannot be applied from here. Use a client that can, or make it in the Commerce admin.',
          ...base.notes,
        ],
        structured: structured('preview_only'),
      });

    const change: ChangeRecord = { ...draft, nonceHash: elicit ? await sha256Hex(nonce) : null };
    if ((await host.store.create(change, MAX_PENDING_CHANGES)) === 'too_many')
      throw new LbError(ErrorCode.WriteLimit, `You already have ${MAX_PENDING_CHANGES} changes waiting.`, {
        hint: 'Approve or reject some of them first; each expires after 30 minutes.',
      });
    const url = host.pageUrl?.(change.id);
    const out = shapeResult(ctx, {
      summary: `Proposed, waiting for approval: ${changeTitle(change)} in scope "${scope.name}". Nothing was changed yet.`,
      ...base,
      notes: [
        ...(url === undefined
          ? []
          : [
              `${host.policy === 'second-person' ? 'A second person must approve it' : 'The person must approve it'} on this page, signed in, within 30 minutes: ${url}`,
              'You cannot approve it. Give the person the link; list_changes shows the result afterwards.',
            ]),
        ...base.notes,
      ],
      structured: structured('pending', {
        change_id: change.id,
        ...(url === undefined ? {} : { approval_url: url }),
      }),
    });
    return elicit ? { ...out, approval: { message, state: `${change.id}.${nonce}` } } : out;
  };

  const def = Object.freeze({
    name: spec.name,
    title: spec.title,
    description: spec.description,
    kind: spec.kind,
    group: 'writes' as const,
    cost: spec.planCost + APPLY_COST,
    inputSchema,
    handler,
  }) as unknown as ToolDefinition;
  MADE.add(def);
  return def;
}
