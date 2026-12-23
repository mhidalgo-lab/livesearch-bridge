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
import type { MonitorRow, MonitorRunRow, Storage, WorkspaceRow } from '@livesearch-bridge/storage';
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
import { type Evaluation, evaluate } from './rules.ts';
import { type Delivery, deliverWebhook, type WebhookSender } from './webhook.ts';

/** How long a claimed run may take before another process may consider it dead. */
export const LEASE_MS: number = 10 * MINUTE_MS;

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
  const check = savedCheckOf(monitor);
  const target =
    check === undefined
      ? { ok: false as const, reason: 'definition-invalid' as PauseReason }
      : await monitorTarget(deps.storage, deps.ring, workspace, monitor.scopeId);
  if (!target.ok || check === undefined) {
    const reason = target.ok ? 'definition-invalid' : target.reason;
    const done = await deps.storage.monitors.finish({
      token,
      revision: monitor.revision,
      run: run({}),
      state: monitor.state,
      pausedReason: reason,
      keepRuns: KEEP_RUNS,
    });
    if (done) await audit(deps, workspace, monitor, 'monitor.pause', reason);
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
  const evaluation = evaluate(stateOf(monitor), rulesOf(monitor), check.queries, outcomes, failure);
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
  const stored = run({
    status: evaluation.status,
    errorCode: evaluation.errorCode,
    requests: admitted,
    result: JSON.stringify({ queries: evaluation.queries, transitions: evaluation.transitions }),
  });
  const done = await deps.storage.monitors.finish({
    token,
    revision: monitor.revision,
    run: stored,
    state: JSON.stringify(evaluation.state),
    keepRuns: KEEP_RUNS,
  });
  await record(deps, workspace, monitor, stored);
  // Changed or deleted while it ran: nothing is stored, so nothing is announced.
  if (!done) return 'discarded';
  if (evaluation.transitions.length > 0 && monitor.sealed !== null) {
    const delivery = await notify(deps, workspace, monitor, stored, evaluation);
    if (delivery.status !== 'delivered') {
      deps.logger.warn('monitor webhook not delivered', { monitor: monitor.id, code: delivery.code });
    }
    await deps.storage.monitors.setDelivery(stored.id, JSON.stringify(delivery));
  }
  return 'ran';
}

/** The webhook body: identifiers, counts, statuses and a link. No name, phrase, SKU or other catalog text. */
export function webhookBody(
  monitor: Pick<MonitorRow, 'id' | 'workspaceId'>,
  run: Pick<MonitorRunRow, 'id' | 'at' | 'status'>,
  evaluation: Pick<Evaluation, 'queries' | 'transitions'>,
  publicUrl: string | undefined,
): string {
  const { queries, transitions } = evaluation;
  const link =
    publicUrl === undefined
      ? null
      : `${publicUrl.endsWith('/') ? publicUrl : `${publicUrl}/`}admin/monitors/${monitor.id}`;
  return JSON.stringify({
    type: 'monitor.transitions',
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
    link,
  });
}

async function notify(
  deps: MonitorRunnerDeps,
  workspace: WorkspaceRow,
  monitor: MonitorRow,
  run: MonitorRunRow,
  evaluation: Evaluation,
): Promise<Delivery> {
  try {
    const hook = await openWebhook(deps.ring, monitor.id, monitor.sealed as string);
    return await deliverWebhook(deps.webhook, deps.clock, {
      url: hook.url,
      secret: hook.secret,
      body: webhookBody(monitor, run, evaluation, deps.publicUrl),
      deliveryId: run.id,
      stop: deps.stop,
    });
  } catch (error) {
    // Delivery never fails the run. The error's text could hold the URL, so only its name is logged.
    deps.logger.warn('monitor webhook failed', {
      monitor: monitor.id,
      workspace: workspace.name,
      error: error instanceof Error ? error.name : typeof error,
    });
    return { status: 'failed', code: 'internal', attempts: 0 };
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
