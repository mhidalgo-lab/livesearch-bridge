// SPDX-License-Identifier: Apache-2.0
// Everything a tool call may use, injected by the host (ADR-0004). Core never reads a global for request data: a
// fresh, frozen context is built for every call (THREAT_MODEL T6), so concurrent calls never see each other's state.

import type { AdminTokenCache } from './admin/signer.ts';
import type { ResponseCache } from './cache.ts';
import { ErrorCode, LbError } from './errors.ts';
import type { ScopeSet } from './livesearch/scope.ts';
import type { Logger } from './logger.ts';
import type { MonitorHost } from './monitors/types.ts';
import type { FetchLike } from './outbound.ts';
import type { CallTelemetry, Telemetry } from './telemetry/telemetry.ts';
import type { WriteHost } from './writes/types.ts';

export interface Clock {
  now(): number;
}

export interface Random {
  bytes(n: number): Uint8Array;
}

export const systemClock: Clock = Object.freeze({ now: () => Date.now() });

export const webCryptoRandom: Random = Object.freeze({
  bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
});

export interface Limiter {
  run<T>(task: () => Promise<T>): Promise<T>;
}

/** Limits, with units in the names. A host may tighten them; nothing raises them past the hard maximums. */
export interface Limits {
  /** Default rows per list call. */
  readonly defaultRows: number;
  /** Most rows a caller may ask for in one call (one upstream page). */
  readonly maxRows: number;
  /** Rows rendered in the text block. */
  readonly maxOutputRows: number;
  /** Upstream response cap, enforced while streaming, before parsing (ADR-0009). */
  readonly maxResponseBytes: number;
  /** Timeout of one upstream request, body included (ADR-0009). */
  readonly requestTimeoutMs: number;
  /** Upstream requests one tool call may make, retries included (ADR-0009). */
  readonly callBudget: number;
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  defaultRows: 20,
  maxRows: 100,
  maxOutputRows: 100,
  maxResponseBytes: 4 * 1024 * 1024,
  requestTimeoutMs: 20_000,
  callBudget: 20,
});

export const HARD_LIMITS: Limits = Object.freeze({
  defaultRows: 100,
  maxRows: 500,
  maxOutputRows: 1_000,
  maxResponseBytes: 16 * 1024 * 1024,
  requestTimeoutMs: 60_000,
  callBudget: 100,
});

/** Per-call budget of upstream requests (ADR-0009). Every attempt, retries included, spends from it. */
export interface Budget {
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  canSpend(n?: number): boolean;
  /** Spend `n` requests or throw LB_BUDGET_EXHAUSTED. */
  spend(n?: number, what?: string): void;
  /** Responses this call took from the response cache (they cost nothing). */
  readonly cacheHits: number;
  /** Age of the oldest cached response this call used, in milliseconds; undefined without a hit. */
  readonly cacheMaxAgeMs: number | undefined;
  recordCacheHit(ageMs: number): void;
}

export function createBudget(limit: number): Budget {
  let used = 0;
  let cacheHits = 0;
  let cacheMaxAgeMs: number | undefined;
  return {
    limit,
    get used() {
      return used;
    },
    get cacheHits() {
      return cacheHits;
    },
    get cacheMaxAgeMs() {
      return cacheMaxAgeMs;
    },
    recordCacheHit(ageMs: number) {
      cacheHits++;
      cacheMaxAgeMs = Math.max(cacheMaxAgeMs ?? 0, ageMs);
    },
    get remaining() {
      return Math.max(0, limit - used);
    },
    canSpend: (n = 1) => used + n <= limit,
    spend(n = 1, what = 'an upstream request') {
      if (used + n > limit) {
        throw new LbError(
          ErrorCode.BudgetExhausted,
          `This call reached its limit of ${limit} upstream requests before ${what}.`,
          {
            hint: 'Ask a narrower question (fewer scopes, fewer checks) or raise LB_CALL_BUDGET.',
            details: { limitRequests: limit, usedRequests: used },
            localDetails: true,
          },
        );
      }
      used += n;
    },
  };
}

/**
 * Where a call gets the limiter of a credential. `LimiterPool` is the process-wide implementation; a team server
 * wraps it per call to charge rate limits and quotas at the one place every upstream attempt passes through.
 */
export interface LimiterSource {
  for(credentialId: string): Limiter;
}

/** Process-lifetime services a host owns and shares across calls. They hold counters and cached upstream responses
 * (keyed by credential and scope, P2-15), never a caller's arguments or results. */
export interface SharedServices {
  readonly fetch: FetchLike;
  readonly limiters: LimiterSource;
  /** Upstream responses reused for a short time (P2-15). Absent: caching is off (`LB_CACHE=off`). */
  readonly responseCache?: ResponseCache;
  /**
   * Imported admin private keys and signed admin tokens, per credential (ADR-0020). Absent: each admin call imports
   * and signs for itself, which is correct and slower.
   */
  readonly adminTokens?: AdminTokenCache;
  /** Set when the operator configured an OTLP endpoint (ADR-0023). */
  readonly telemetry?: Telemetry;
}

/** What `whoami` reports about the workspace a team-server call runs in. Our own configuration, never upstream text. */
export interface TenantInfo {
  readonly workspace: string;
  /** The effective per-call budget (workspace, grant and server limit). */
  readonly callBudget: number;
  /** Upstream requests per UTC day for the workspace; null = no quota. */
  readonly dailyQuota: number | null;
  /** Upstream requests the workspace used so far today (UTC), when the call started. */
  readonly usedToday: number;
  /** Upstream requests per UTC day for the caller's own grant; null = no quota. */
  readonly grantDailyQuota?: number | null;
  /** Upstream requests the caller used in this workspace so far today (UTC), when the call started. */
  readonly grantUsedToday?: number;
}

/** The client side of an approval through elicitation (ADR-0021). */
export interface Interaction {
  /** The client declared form elicitation. */
  readonly canElicit: boolean;
  /** The echoed state of an earlier round: untrusted, checked against the stored change. */
  readonly state?: string;
  /** The person's answer in this round. `approve` is true only for an accepted form with an explicit yes. */
  readonly answer?: 'approve' | 'reject';
}

export interface ToolContext {
  /** Aborted when nobody wants the call any more (a cancelled or timed-out task, ADR-0025): waits between retries end. */
  readonly stopped?: AbortSignal;
  readonly requestId: string;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  readonly budget: Budget;
  readonly limits: Limits;
  /** The scopes this caller may query; tools pick one by name (`scope` argument) or use the default. */
  readonly scopes: ScopeSet;
  readonly services: SharedServices;
  /** Names of the tools this caller holds; a composite may only read through these (fails closed when empty). */
  readonly grantedTools: readonly string[];
  /**
   * Tools the caller holds by name and group but is not offered, because their declared cost exceeds the effective
   * call budget (or what the plan allows in one request). Sorted by name; our own names, `whoami` lists them.
   */
  readonly hiddenByBudget?: readonly string[];
  /**
   * Admin tools the caller's groups include but that are not offered because no scope has an admin credential
   * (ADR-0020). Sorted by name; our own names, `whoami` explains them.
   */
  readonly hiddenWithoutAdmin?: readonly string[];
  /** Set by the team server only (absent on stdio). */
  readonly tenant?: TenantInfo;
  /** Set by a host that allows writes (ADR-0021): where changes are stored and how they are approved. */
  readonly writes?: WriteHost;
  /** Set by a host that has search quality monitors (ADR-0022), limited to what the caller may read. */
  readonly monitors?: MonitorHost;
  /** What this request's client can do and answered; set by the MCP server, never by a host or a tool argument. */
  readonly interaction?: Interaction;
  /** This tool call's telemetry; set by the MCP server from `services.telemetry`. */
  readonly telemetry?: CallTelemetry;
  /** Test-only upstream override (loopback only, checked by the host). */
  readonly endpointOverride?: string;
  /**
   * Upstream attempts this call's limiters actually admitted (set by the team server). The budget counts an attempt
   * before the limiters decide, so an attempt a ceiling, a rate limit or a quota refused is in `budget.used` but not
   * here; billing and audit use this figure. Absent: every attempt the budget counted was admitted.
   */
  readonly admittedRequests?: () => number;
}

export function freezeContext(ctx: ToolContext): ToolContext {
  return Object.freeze({ ...ctx, grantedTools: Object.freeze([...ctx.grantedTools]) });
}

/** A request id: 16 random hex characters. */
export function newRequestId(random: Random): string {
  return Array.from(random.bytes(8), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A UUID v4 for `X-Request-Id` headers. */
export function uuidV4(random: Random): string {
  const b = random.bytes(16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
