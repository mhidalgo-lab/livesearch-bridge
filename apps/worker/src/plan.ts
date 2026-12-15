// SPDX-License-Identifier: Apache-2.0
// Plan presets (ADR-0016): what a Worker invocation may do on the Free and Paid plans. Every per-call setting of the
// Worker is capped by the preset of `LB_PLAN`; a larger value fails the boot.

export type PlanName = 'free' | 'paid';

export interface PlanPreset {
  readonly name: PlanName;
  /** Upstream requests one HTTP request may make in total, shared by every call of a JSON-RPC batch (P4-03). */
  readonly upstreamRequestsPerHttpRequest: number;
  /** Ceiling of one tool call's upstream requests (`LB_CALL_BUDGET`). */
  readonly callBudget: number;
  /** Upstream requests in flight per credential (`LB_CONCURRENCY`). */
  readonly concurrency: number;
  /** Timeout of one upstream request (`LB_LIMITS_TIMEOUT_MS`). */
  readonly upstreamTimeoutMs: number;
}

export const PLAN_PRESETS: Readonly<Record<PlanName, PlanPreset>> = Object.freeze({
  free: Object.freeze({
    name: 'free',
    upstreamRequestsPerHttpRequest: 40,
    callBudget: 20,
    concurrency: 4,
    upstreamTimeoutMs: 15_000,
  }),
  paid: Object.freeze({
    name: 'paid',
    upstreamRequestsPerHttpRequest: 1_000,
    callBudget: 100,
    concurrency: 6,
    upstreamTimeoutMs: 20_000,
  }),
});

export const PLAN_NAMES: readonly PlanName[] = Object.freeze(['free', 'paid']);
