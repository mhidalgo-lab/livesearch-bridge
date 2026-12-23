// SPDX-License-Identifier: Apache-2.0
// Per-call limiters of the team server (P3-07). Every upstream attempt passes through `limiters.for(credentialId).run`
// in core's client, and that is the one place where the credential of the attempt is known exactly (a fetch wrapper
// sees only a URL and headers). So the credential rate limit and the daily workspace quota are charged here, before the
// attempt is queued behind the process-wide concurrency limiter. A refusal is thrown as an `LbError` and reaches the
// agent as a tool error with a hint, not as an HTTP error.

import { isMemberCredentialId } from '@livesearch-bridge/auth';
import {
  type Clock,
  ErrorCode,
  LbError,
  type Limiter,
  type LimiterPool,
  type LimiterSource,
} from '@livesearch-bridge/core';
import type { Storage, WorkspaceRow } from '@livesearch-bridge/storage';
import { utcDay } from './audit.ts';
import type { RateLimiter } from './ratelimit.ts';

/** Upstream requests left for one HTTP request, shared by all the calls of its JSON-RPC batch (ADR-0016). */
export interface RequestBudget {
  readonly limit: number;
  /** Takes one upstream request or throws `LB_BUDGET_EXHAUSTED` with a hint that names the HTTP request. */
  take(): void;
}

export function createRequestBudget(limit: number): RequestBudget {
  let used = 0;
  return {
    limit,
    take() {
      if (used >= limit) {
        throw new LbError(
          ErrorCode.BudgetExhausted,
          `This HTTP request reached its limit of ${limit} upstream requests, shared by all the calls it carries.`,
          {
            hint: 'Send the remaining calls in a separate request, or ask for fewer checks per call.',
            details: { limitRequests: limit, usedRequests: used },
            localDetails: true,
          },
        );
      }
      used++;
    },
  };
}

export interface TenantLimiterDeps {
  readonly pool: LimiterPool;
  readonly rate: RateLimiter;
  readonly storage: Pick<Storage, 'getUsage' | 'takeUsage' | 'takeQuotas' | 'getUsageToday'>;
  /** The request-level ceiling (Workers); absent on `serve`. */
  readonly requestBudget?: RequestBudget;
  readonly clock: Clock;
  readonly workspace: Pick<WorkspaceRow, 'id' | 'name' | 'dailyQuota'>;
  /** The caller's grant: its own daily quota (ADR-0026). Absent or with a null quota: only the workspace's applies. */
  readonly grant?: { readonly userId: string; readonly dailyQuota: number | null };
  /** Set for a pass-through workspace: the caller's key is caller-chosen, so its attempts also count against the user. */
  readonly passThroughUserId?: string;
  /**
   * The caller, for personal scopes (ADR-0018): each personal scope has its own bucket, so a user holding several
   * would multiply their share; every attempt of a personal scope is also charged to the user's one shared bucket.
   */
  readonly memberUserId?: string;
}

/**
 * What a finished call adds to the upstream counters of the workspace and of the caller (ADR-0026). The attempts a
 * quota check already counted are not added again.
 */
export function usageCounts(
  access: {
    readonly user: { readonly id: string };
    readonly dailyQuota: number | null;
    readonly grantDailyQuota: number | null;
  },
  admitted: number,
): { upstreamRequests: number; grant: { userId: string; upstreamRequests: number } } {
  const counted = access.grantDailyQuota !== null;
  return {
    upstreamRequests: counted || access.dailyQuota !== null ? 0 : admitted,
    grant: { userId: access.user.id, upstreamRequests: counted ? 0 : admitted },
  };
}

/** A limiter source that can also report, per call, the attempts that passed every check. */
export interface CountingLimiterSource extends LimiterSource {
  /** A source for one tool call; `onAdmitted` runs once for each attempt the ceiling, rate limit and quota admitted. */
  forCall(onAdmitted: () => void): LimiterSource;
}

/** Wraps the shared per-credential concurrency pool with the credential rate limit and the daily quotas. */
export function tenantLimiters(deps: TenantLimiterDeps): CountingLimiterSource {
  // Once the daily quota refused an attempt, later attempts of this request fail without asking the database again
  // (each question is a D1 query, and the Free plan allows 50 per invocation).
  let quotaRefusal: Promise<LbError> | undefined;
  const admit = async (credentialId: string): Promise<void> => {
    deps.requestBudget?.take();
    if (quotaRefusal !== undefined) throw await quotaRefusal;
    const now = deps.clock.now();
    const day = utcDay(now);
    // A pass-through key is chosen by the caller, so cycling keys must not mint fresh buckets: the same attempt is also
    // charged to one bucket of the user (class `credential`, so the same per-minute limit) shared by all their keys.
    const keys = [`credential:${credentialId}`];
    if (deps.passThroughUserId !== undefined) keys.push(`credential:user:${deps.passThroughUserId}`);
    else if (deps.memberUserId !== undefined && isMemberCredentialId(credentialId)) {
      keys.push(`credential:user:${deps.memberUserId}`);
    }
    const decision = await deps.rate.takeAll(keys, 1, now);
    if (!decision.ok) {
      throw new LbError(
        ErrorCode.UpstreamRateLimited,
        "This server is limiting upstream requests for this storefront key (its own limit, not Adobe's).",
        {
          hint: `Wait ${decision.retryAfterSeconds} seconds and try again, or ask for fewer checks per call.`,
          details: { retryAfterSeconds: decision.retryAfterSeconds },
          localDetails: true,
        },
      );
    }
    const quota = deps.workspace.dailyQuota;
    const own = deps.grant?.dailyQuota ?? null;
    // Without a quota nothing is counted here: the finished call adds its attempts to the day in the one batch that
    // also writes its audit row (`recordToolCall`), which keeps a call at one database query however many attempts it
    // made.
    if (quota === null && own === null) return;
    // With a quota, check and count in one statement or batch: concurrent calls can never take the day past either
    // quota, and a refusal by one counts nothing against the other.
    const taken =
      own === null
        ? (await deps.storage.takeUsage(deps.workspace.id, day, 1, quota as number)) !== undefined
        : await deps.storage.takeQuotas(
            deps.workspace.id,
            (deps.grant as { userId: string }).userId,
            day,
            1,
            {
              workspace: quota,
              grant: own,
            },
          );
    if (!taken) {
      // The totals are read once per request, however many attempts a quota refuses (each read is a D1 query).
      quotaRefusal ??= refusal(day);
      throw await quotaRefusal;
    }
  };
  /** Which of the two limits is used up, in our own words. */
  const refusal = async (day: string): Promise<LbError> => {
    const quota = deps.workspace.dailyQuota;
    const own = deps.grant?.dailyQuota ?? null;
    if (own !== null) {
      const used = await deps.storage.getUsageToday(
        deps.workspace.id,
        (deps.grant as { userId: string }).userId,
        day,
      );
      if (used.grant >= own) {
        return new LbError(
          ErrorCode.BudgetExhausted,
          `Your daily limit of ${own} upstream requests in workspace "${deps.workspace.name}" is used up.`,
          {
            hint: 'The count restarts at 00:00 UTC. Ask an administrator to raise the quota of your grant, or wait.',
            details: { grantDailyQuota: own, grantUsedToday: used.grant },
            localDetails: true,
          },
        );
      }
      return workspaceRefusal(quota as number, used.workspace);
    }
    return workspaceRefusal(
      quota as number,
      (await deps.storage.getUsage(deps.workspace.id, day)).upstreamRequests,
    );
  };
  const workspaceRefusal = (quota: number, used: number): LbError =>
    new LbError(
      ErrorCode.BudgetExhausted,
      `The daily limit of ${quota} upstream requests for workspace "${deps.workspace.name}" is used up.`,
      {
        hint: 'The count restarts at 00:00 UTC. Ask an administrator to raise the workspace quota, or wait.',
        details: { dailyQuota: quota, usedToday: used },
        localDetails: true,
      },
    );
  const source = (onAdmitted: () => void): LimiterSource => ({
    for(credentialId: string): Limiter {
      const inner = deps.pool.for(credentialId);
      return {
        async run<T>(task: () => Promise<T>): Promise<T> {
          await admit(credentialId);
          onAdmitted();
          return inner.run(task);
        },
      };
    },
  });
  return { ...source(() => undefined), forCall: source };
}
