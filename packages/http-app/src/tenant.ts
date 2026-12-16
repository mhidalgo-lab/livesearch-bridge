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
  readonly storage: Pick<Storage, 'getUsage' | 'takeUsage'>;
  /** The request-level ceiling (Workers); absent on `serve`. */
  readonly requestBudget?: RequestBudget;
  readonly clock: Clock;
  readonly workspace: Pick<WorkspaceRow, 'id' | 'name' | 'dailyQuota'>;
  /** Set for a pass-through workspace: the caller's key is caller-chosen, so its attempts also count against the user. */
  readonly passThroughUserId?: string;
  /**
   * The caller, for personal scopes (ADR-0018): each personal scope has its own bucket, so a user holding several
   * would multiply their share; every attempt of a personal scope is also charged to the user's one shared bucket.
   */
  readonly memberUserId?: string;
}

/** A limiter source that can also report, per call, the attempts that passed every check. */
export interface CountingLimiterSource extends LimiterSource {
  /** A source for one tool call; `onAdmitted` runs once for each attempt the ceiling, rate limit and quota admitted. */
  forCall(onAdmitted: () => void): LimiterSource;
}

/** Wraps the shared per-credential concurrency pool with the credential rate limit and the workspace daily quota. */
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
    // Without a quota nothing is counted here: the finished call adds its attempts to the day in the one batch that
    // also writes its audit row (`recordToolCall`), which keeps a call at one database query however many attempts it
    // made.
    if (quota === null) return;
    // With a quota, check and count in one statement: concurrent calls can never take the day past the quota.
    if ((await deps.storage.takeUsage(deps.workspace.id, day, 1, quota)) === undefined) {
      // The total is read once per request, however many attempts the quota refuses (each read is a D1 query).
      quotaRefusal ??= (async () => {
        const used = (await deps.storage.getUsage(deps.workspace.id, day)).upstreamRequests;
        return new LbError(
          ErrorCode.BudgetExhausted,
          `The daily limit of ${quota} upstream requests for workspace "${deps.workspace.name}" is used up.`,
          {
            hint: 'The count restarts at 00:00 UTC. Ask an administrator to raise the workspace quota, or wait.',
            details: { dailyQuota: quota, usedToday: used },
            localDetails: true,
          },
        );
      })();
      throw await quotaRefusal;
    }
  };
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
