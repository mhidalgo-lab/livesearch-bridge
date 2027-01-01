// SPDX-License-Identifier: Apache-2.0
// Runs due monitors (ADR-0022). The host calls `runDueMonitors` on its own schedule (an in-process timer on `serve`, a
// cron trigger on the Worker); a tick does bounded work and keeps nothing between ticks. A run goes through the limits
// of a tool call: the workspace's daily quota, the credential rate limit, the call budget and the response cap. It
// never uses the response cache.

import type { KeyRing } from '@livesearch-bridge/auth';
import type { Clock, FetchLike } from '@livesearch-bridge/core';
import {
  type AdminTokenCache,
  createBudget,
  ErrorCode,
  isLbError,
  type Limiter,
  type LimiterPool,
  type Limits,
  type Logger,
  newRequestId,
  type QueryOutcome,
  type Random,
  runQueryChecks,
  type Telemetry,
  type ToolContext,
  uuidV4,
  withCustomerGroup,
} from '@livesearch-bridge/core';
import type {
  MonitorNotice,
  MonitorRow,
  MonitorRunRow,
  Storage,
  WorkspaceRow,
} from '@livesearch-bridge/storage';
import { utcDay } from '../audit.ts';
import type { RateLimiter } from '../ratelimit.ts';
import { createRequestBudget, tenantLimiters } from '../tenant.ts';
import {
  KEEP_RUNS,
  MINUTE_MS,
  monitorTarget,
  nextSlot,
  openWebhook,
  type PauseReason,
  rulesOf,
  savedCheckOf,
  stateOf,
} from './definition.ts';
import { type Evaluation, evaluate, FULL_COVERAGE, nextCoverage } from './rules.ts';
import { type Delivery, deliverWebhook, type WebhookSender } from './webhook.ts';

/** How long a claimed run may take before another process may consider it dead. */
export const LEASE_MS: number = 10 * MINUTE_MS;
/** How long a claimed notification is left alone: more than one round of attempts can take. */
const SEND_LEASE_MS: number = 5 * MINUTE_MS;
/** A notification is tried for a day. */
const GIVE_UP_MS: number = 1440 * MINUTE_MS;
/** Earlier notifications one tick sends: each is up to four database queries, and Workers Free allows 50 (ADR-0016). */
const NOTICES_PER_TICK = 3;

export interface MonitorRunnerDeps {
  readonly storage: Storage;
  readonly ring: KeyRing;
  readonly fetch: FetchLike;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  /** The server's limits; `callBudget` caps the workspace's. */
  readonly limits: Limits;
  readonly pool: LimiterPool;
  readonly rateLimiter: RateLimiter;
  /** Upstream requests one run may make in total (the Worker's plan ceiling). */
  readonly requestBudget?: number | undefined;
  readonly adminTokens?: AdminTokenCache | undefined;
  readonly telemetry?: Telemetry | undefined;
  readonly endpointOverride?: string | undefined;
  /** `LB_PUBLIC_URL`, for the panel link in a webhook. */
  readonly publicUrl?: string | undefined;
  readonly webhook: WebhookSender;
  /** Aborted when the host is closing and the run must end now: its slot is given back. */
  readonly stop?: AbortSignal | undefined;
}

export interface TickReport {
  readonly ran: number;
  readonly paused: number;
  readonly failed: number;
}

export async function runDueMonitors(
  deps: MonitorRunnerDeps,
  options: { readonly maxRuns: number; readonly shouldStop?: () => boolean },
): Promise<TickReport> {
  let ran = 0;
  let paused = 0;
  let failed = 0;
  const due = await deps.storage.monitors.due(deps.clock.now(), options.maxRuns);
  for (const monitor of due) {
    if (options.shouldStop?.() === true) break;
    try {
      const outcome = await runMonitor(deps, monitor);
      if (outcome === 'ran') ran++;
      else if (outcome === 'paused') paused++;
    } catch (error) {
      // Our own storage or a bug: the lease runs out and the next slot is tried.
      failed++;
      deps.logger.error('monitor run failed', {
        monitor: monitor.id,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  try {
    await sendDue(deps, () => options.shouldStop?.() === true || deps.stop?.aborted === true);
  } catch (error) {
    deps.logger.error('monitor notifications failed', {
      error: error instanceof Error ? error.name : typeof error,
    });
  }
  return { ran, paused, failed };
}

function stoppable(fetch: FetchLike, stop: AbortSignal | undefined): FetchLike {
  if (stop === undefined) return fetch;
  return (url, init) =>
    fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, stop]) : stop });
}

/** `skipped`: another process or isolate took this slot. */
export async function runMonitor(
  deps: MonitorRunnerDeps,
  monitor: MonitorRow,
): Promise<'ran' | 'paused' | 'skipped' | 'discarded'> {
  const startedAt = deps.clock.now();
  const token = uuidV4(deps.random);
  const claimed = await deps.storage.monitors.claim({
    id: monitor.id,
    revision: monitor.revision,
    seenNextRunAt: monitor.nextRunAt,
    nextRunAt: nextSlot(monitor.nextRunAt, monitor.intervalMinutes, startedAt),
    token,
    leaseUntil: startedAt + LEASE_MS,
    now: startedAt,
  });
  if (!claimed) return 'skipped';

  const run = (fields: Partial<MonitorRunRow>): MonitorRunRow => ({
    id: uuidV4(deps.random),
    monitorId: monitor.id,
    at: startedAt,
    inputRevision: monitor.inputRevision,
    status: 'error',
    errorCode: null,
    requests: 0,
    result: '{}',
    delivery: null,
    ...fields,
  });
  const workspace = await deps.storage.getWorkspace(monitor.workspaceId);
  if (workspace === undefined) return 'skipped';
  const state = stateOf(monitor);
  const coverage = state.coverage ?? FULL_COVERAGE;
  const noticeOf = (id: string, body: string): MonitorNotice => {
    const now = deps.clock.now();
    return {
      id,
      monitorId: monitor.id,
      inputRevision: monitor.inputRevision,
      body,
      createdAt: now,
      // This run sends it at once; another process takes over only when this one died.
      nextAt: now + SEND_LEASE_MS,
      attempts: 0,
    };
  };
  const check = savedCheckOf(monitor);
  const target =
    check === undefined
      ? { ok: false as const, reason: 'definition-invalid' as PauseReason }
      : await monitorTarget(deps.storage, deps.ring, workspace, monitor.scopeId);
  if (!target.ok || check === undefined) {
    const reason = target.ok ? 'definition-invalid' : target.reason;
    const missedRuns = coverage.missed + 1;
    // A disabled workspace sends nothing: somebody switched it off.
    const notice =
      monitor.sealed === null || reason === 'workspace-disabled'
        ? undefined
        : noticeOf(
            uuidV4(deps.random),
            webhookBody(
              monitor,
              { id: null, at: startedAt, status: 'paused' },
              { queries: [], transitions: [] },
              deps.publicUrl,
              { state: 'lost', reason: 'paused', code: reason, missedRuns },
            ),
          );
    const done = await deps.storage.monitors.finish({
      token,
      revision: monitor.revision,
      run: run({}),
      state: JSON.stringify({ ...state, coverage: { missed: missedRuns, lost: true } }),
      pausedReason: reason,
      keepRuns: KEEP_RUNS,
      notice,
    });
    if (done) await audit(deps, workspace, monitor, 'monitor.pause', reason);
    if (done && notice !== undefined) await send(deps, monitor, notice);
    return done ? 'paused' : 'discarded';
  }

  const requestId = newRequestId(deps.random);
  const callBudget = Math.max(
    1,
    Math.min(workspace.callBudget, deps.limits.callBudget, deps.requestBudget ?? Number.POSITIVE_INFINITY),
  );
  let admitted = 0;
  const limiters = tenantLimiters({
    pool: deps.pool,
    rate: deps.rateLimiter,
    storage: deps.storage,
    clock: deps.clock,
    workspace,
    ...(deps.requestBudget === undefined ? {} : { requestBudget: createRequestBudget(deps.requestBudget) }),
  }).forCall(() => {
    admitted++;
  });
  const telemetry = deps.telemetry?.call('check_search_queries', startedAt);
  const ctx: ToolContext = Object.freeze({
    requestId,
    clock: deps.clock,
    random: deps.random,
    logger: deps.logger.child({ requestId, monitor: monitor.id }),
    budget: createBudget(callBudget),
    limits: { ...deps.limits, callBudget },
    scopes: target.scopes,
    services: {
      fetch: stoppable(deps.fetch, deps.stop),
      limiters: { for: (id: string): Limiter => limiters.for(id) },
      ...(deps.adminTokens === undefined ? {} : { adminTokens: deps.adminTokens }),
      ...(deps.telemetry === undefined ? {} : { telemetry: deps.telemetry }),
    },
    grantedTools: [],
    ...(deps.stop === undefined ? {} : { stopped: deps.stop }),
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(deps.endpointOverride === undefined ? {} : { endpointOverride: deps.endpointOverride }),
  });

  let outcomes: readonly QueryOutcome[] = [];
  let failure: string | undefined;
  try {
    const scope =
      check.customer_group === undefined
        ? target.scope
        : (withCustomerGroup(target.scope, check.customer_group) as typeof target.scope);
    outcomes = (await runQueryChecks(ctx, scope, check.queries)).outcomes;
  } catch (error) {
    failure = isLbError(error) ? error.code : 'LB_INTERNAL';
  }
  const stopped = deps.stop?.aborted === true;
  const evaluation = evaluate(state, rulesOf(monitor), check.queries, outcomes, failure);
  telemetry?.end({
    endMs: deps.clock.now(),
    errorCode: stopped ? ErrorCode.Cancelled : evaluation.status === 'error' ? evaluation.errorCode : null,
    upstreamRequests: admitted,
    cacheHits: ctx.budget.cacheHits,
    budgetUsed: ctx.budget.used,
    budgetLimit: ctx.budget.limit,
  });
  if (stopped) {
    // Closing: what was sent is accounted for, and the next start runs the slot again.
    await record(deps, workspace, monitor, run({ errorCode: ErrorCode.Cancelled, requests: admitted }));
    await deps.storage.monitors.release(monitor.id, token, startedAt);
    return 'discarded';
  }
  const checkedAll = evaluation.queries.every((q) => q.status !== 'unknown');
  const next = nextCoverage(coverage, checkedAll, monitor.intervalMinutes);
  const health: HealthChange | null =
    next.change === undefined
      ? null
      : {
          state: next.change,
          reason: next.change === 'lost' ? 'unchecked' : null,
          code: next.change === 'lost' ? evaluation.errorCode : null,
          missedRuns: next.coverage.missed,
        };
  const stored = run({
    status: evaluation.status,
    errorCode: evaluation.errorCode,
    requests: admitted,
    result: JSON.stringify({
      queries: evaluation.queries,
      transitions: evaluation.transitions,
      ...(next.change === undefined ? {} : { coverage: next.change }),
    }),
  });
  const notice =
    monitor.sealed === null || (evaluation.transitions.length === 0 && health === null)
      ? undefined
      : noticeOf(stored.id, webhookBody(monitor, stored, evaluation, deps.publicUrl, health));
  const done = await deps.storage.monitors.finish({
    token,
    revision: monitor.revision,
    run: stored,
    state: JSON.stringify({ ...evaluation.state, coverage: next.coverage }),
    keepRuns: KEEP_RUNS,
    notice,
  });
  await record(deps, workspace, monitor, stored);
  // Changed or deleted while it ran: nothing is stored, so nothing is announced.
  if (!done) return 'discarded';
  if (notice !== undefined) await send(deps, monitor, notice);
  return 'ran';
}

/** What a body says about coverage (ADR-0029): our own codes only. */
export interface HealthChange {
  readonly state: 'lost' | 'restored';
  /** Why it was lost: runs that could not check everything, or a pause. Null when restored. */
  readonly reason: 'unchecked' | 'paused' | null;
  /** The pause reason, or the error code of the run. */
  readonly code: string | null;
  readonly missedRuns: number;
}

/** The webhook body: identifiers, counts, statuses and a link. No name, phrase, SKU or other catalog text. */
export function webhookBody(
  monitor: Pick<MonitorRow, 'id' | 'workspaceId'>,
  /** `id` null: a pause, which stores no run. */
  run: { readonly id: string | null; readonly at: number; readonly status: string },
  evaluation: Pick<Evaluation, 'queries' | 'transitions'>,
  publicUrl: string | undefined,
  health: HealthChange | null = null,
): string {
  const { queries, transitions } = evaluation;
  const link =
    publicUrl === undefined
      ? null
      : `${publicUrl.endsWith('/') ? publicUrl : `${publicUrl}/`}admin/monitors/${monitor.id}`;
  return JSON.stringify({
    type: transitions.length > 0 ? 'monitor.transitions' : 'monitor.health',
    monitorId: monitor.id,
    workspaceId: monitor.workspaceId,
    runId: run.id,
    at: new Date(run.at).toISOString(),
    status: run.status,
    counts: {
      queries: queries.length,
      checked: queries.filter((q) => q.status !== 'unknown').length,
      failing: queries.filter((q) => q.status === 'fail').length,
      regressed: transitions.filter((t) => t.state === 'regressed').length,
      recovered: transitions.filter((t) => t.state === 'recovered').length,
    },
    // `query` is the position of the query in the monitor, from 0.
    transitions: transitions.map((t) => ({ query: t.query, rule: t.rule, state: t.state })),
    health,
    link,
  });
}

/** When to try an undelivered notification again: 5 minutes, then as long as it has waited, at most 3 hours. */
export function nextDelivery(createdAt: number, now: number): number | undefined {
  const wait = Math.min(180 * MINUTE_MS, Math.max(5 * MINUTE_MS, now - createdAt));
  return now + wait > createdAt + GIVE_UP_MS ? undefined : now + wait;
}

/** Sends one claimed notification and stores what became of it. Never throws for a receiver or a webhook problem. */
async function send(deps: MonitorRunnerDeps, monitor: MonitorRow, notice: MonitorNotice): Promise<void> {
  let sent: Delivery;
  try {
    const hook = await openWebhook(deps.ring, monitor.id, monitor.sealed as string);
    sent = await deliverWebhook(deps.webhook, deps.clock, {
      url: hook.url,
      secret: hook.secret,
      body: notice.body,
      deliveryId: notice.id,
      stop: deps.stop,
    });
  } catch (error) {
    // The error's text could hold the URL, so only its name is logged.
    deps.logger.warn('monitor webhook failed', {
      monitor: monitor.id,
      error: error instanceof Error ? error.name : typeof error,
    });
    sent = { status: 'failed', code: 'internal', attempts: 0 };
  }
  const delivery: Delivery = { ...sent, attempts: notice.attempts + sent.attempts };
  if (delivery.status !== 'delivered')
    deps.logger.warn('monitor webhook not delivered', { monitor: monitor.id, code: delivery.code });
  const now = deps.clock.now();
  // Stopped because the server closes: whoever starts next sends it.
  const again =
    delivery.status !== 'failed'
      ? undefined
      : delivery.code === 'stopped'
        ? now
        : nextDelivery(notice.createdAt, now);
  if (again === undefined) await deps.storage.monitors.endNotice(notice.id, JSON.stringify(delivery));
  else
    await deps.storage.monitors.retryNotice(
      notice.id,
      again,
      delivery.attempts,
      JSON.stringify({ ...delivery, status: 'pending' } satisfies Delivery),
    );
}

/** Notifications of earlier runs that are still to be delivered (ADR-0029). */
async function sendDue(deps: MonitorRunnerDeps, shouldStop: () => boolean): Promise<void> {
  const { monitors } = deps.storage;
  for (const notice of await monitors.dueNotices(deps.clock.now(), NOTICES_PER_TICK)) {
    if (shouldStop()) return;
    const now = deps.clock.now();
    if (!(await monitors.claimNotice(notice.id, notice.nextAt, now + SEND_LEASE_MS))) continue;
    const monitor = await monitors.get(notice.monitorId);
    if (monitor === undefined) continue;
    const workspace = await deps.storage.getWorkspace(monitor.workspaceId);
    const unwanted =
      workspace === undefined || workspace.disabledAt !== null
        ? 'workspace-disabled'
        : monitor.sealed === null
          ? 'no-webhook'
          : !monitor.enabled
            ? 'disabled'
            : monitor.inputRevision !== notice.inputRevision
              ? 'superseded'
              : now > notice.createdAt + GIVE_UP_MS
                ? 'expired'
                : undefined;
    if (unwanted === undefined) await send(deps, monitor, notice);
    else
      await monitors.endNotice(
        notice.id,
        JSON.stringify({
          status: 'dropped',
          code: unwanted,
          attempts: notice.attempts,
        } satisfies Delivery),
      );
  }
}

async function audit(
  deps: MonitorRunnerDeps,
  workspace: WorkspaceRow,
  monitor: MonitorRow,
  name: string,
  outcome: string,
): Promise<void> {
  await deps.storage.appendAudit({
    at: deps.clock.now(),
    requestId: crypto.randomUUID(),
    userId: null,
    tokenId: null,
    workspaceId: workspace.id,
    scopes: [monitor.scopeName],
    action: 'admin',
    name,
    target: monitor.id,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome,
    keyFingerprint: null,
  });
}

/** One audit row and the day's counters, as for a tool call. A failure is logged, never fatal. */
async function record(
  deps: MonitorRunnerDeps,
  workspace: WorkspaceRow,
  monitor: MonitorRow,
  run: MonitorRunRow,
): Promise<void> {
  try {
    const at = deps.clock.now();
    await deps.storage.recordToolCall(
      {
        at,
        requestId: uuidV4(deps.random),
        userId: null,
        tokenId: null,
        workspaceId: workspace.id,
        scopes: [monitor.scopeName],
        action: 'tool',
        name: 'check_search_queries',
        target: monitor.id,
        argNames: [],
        upstreamRequests: run.requests,
        durationMs: Math.max(0, at - run.at),
        outcome: run.status === 'error' ? (run.errorCode ?? 'LB_INTERNAL') : 'ok',
        keyFingerprint: null,
      },
      {
        workspaceId: workspace.id,
        day: utcDay(at),
        calls: 1,
        // With a quota the attempts were counted one by one when they were admitted.
        upstreamRequests: workspace.dailyQuota === null ? run.requests : 0,
      },
    );
  } catch (error) {
    deps.logger.error('audit write failed', {
      monitor: monitor.id,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}
