// SPDX-License-Identifier: Apache-2.0
// Plan presets (ADR-0016): what a Worker invocation may do on the Free and Paid plans. Every per-call setting of the
// Worker is capped by the preset of `LB_PLAN`; a larger value fails the boot.

export type PlanName = 'free' | 'paid';

export interface PlanPreset {
  readonly name: PlanName;
  /**
   * Upstream requests one HTTP request may make in total, shared by every call of a JSON-RPC batch (P4-03). It is set
   * so that the invocation also stays within its D1 queries (`d1QueriesPerInvocation`), see `worstCaseD1Queries`.
   */
  readonly upstreamRequestsPerHttpRequest: number;
  /** Ceiling of one tool call's upstream requests (`LB_CALL_BUDGET`). */
  readonly callBudget: number;
  /**
   * Most estimated heap bytes of the response cache (`LB_CACHE_MAX_BYTES` may lower it). A Worker isolate has 128 MB in
   * all, shared by concurrent requests, so the cache gets a fraction of it.
   */
  readonly cacheMaxBytes: number;
  /** Upstream requests in flight per credential (`LB_CONCURRENCY`). */
  readonly concurrency: number;
  /** Timeout of one upstream request (`LB_LIMITS_TIMEOUT_MS`). */
  readonly upstreamTimeoutMs: number;
  /** Monitors one scheduled tick may run (ADR-0022). */
  readonly monitorsPerTick: number;
  /** Platform limit: external subrequests (`fetch`) per invocation. */
  readonly subrequestsPerInvocation: number;
  /** Platform limit: D1 queries per invocation (a `batch` counts as one). */
  readonly d1QueriesPerInvocation: number;
}

export const PLAN_PRESETS: Readonly<Record<PlanName, PlanPreset>> = Object.freeze({
  free: Object.freeze({
    name: 'free',
    upstreamRequestsPerHttpRequest: 28,
    callBudget: 8,
    concurrency: 4,
    cacheMaxBytes: 16 * 1024 * 1024,
    upstreamTimeoutMs: 15_000,
    monitorsPerTick: 1,
    subrequestsPerInvocation: 50,
    d1QueriesPerInvocation: 50,
  }),
  paid: Object.freeze({
    name: 'paid',
    upstreamRequestsPerHttpRequest: 900,
    callBudget: 100,
    concurrency: 6,
    cacheMaxBytes: 32 * 1024 * 1024,
    upstreamTimeoutMs: 20_000,
    monitorsPerTick: 10,
    subrequestsPerInvocation: 10_000,
    d1QueriesPerInvocation: 1_000,
  }),
});

export const PLAN_NAMES: readonly PlanName[] = Object.freeze(['free', 'paid']);

/** Most `tools/call` messages one HTTP request carries (`MAX_BATCH_MESSAGES` of the HTTP app). */
export const MAX_CALLS_PER_REQUEST = 10;

/**
 * D1 queries of one HTTP request in the worst case, for the arithmetic of ADR-0016 (`docs` and a test keep the preset
 * honest). Each line is one query:
 *
 * - token lookup, last-used update, access lookup: 3
 * - `whoami` reading today's usage: 1
 * - one audit-and-usage batch per finished call: one for each call
 * - the daily quota (a workspace that has one) takes one query per upstream attempt
 * - the first refusal by the quota reads today's total once: 1
 * - the monitors of the workspace, read once: 1, and one more for each `get_monitor_history` call. Such a call makes no
 *   upstream attempt, so the worst mix is the one where the other calls can still use up the attempts.
 */
export function worstCaseD1Queries(
  plan: Pick<PlanPreset, 'upstreamRequestsPerHttpRequest' | 'callBudget'>,
  calls = MAX_CALLS_PER_REQUEST,
): number {
  let mixed = 0;
  for (let histories = 0; histories <= calls; histories++) {
    const attempts = Math.min(plan.upstreamRequestsPerHttpRequest, plan.callBudget * (calls - histories));
    mixed = Math.max(mixed, attempts + (histories === 0 ? 0 : 1 + histories));
  }
  return 3 + 1 + calls + mixed + 1;
}
