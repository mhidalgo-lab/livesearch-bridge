// SPDX-License-Identifier: Apache-2.0
// Per-call limiters of the team server (P3-07). Every upstream attempt passes through `limiters.for(credentialId).run`
// in core's client, and that is the one place where the credential of the attempt is known exactly (a fetch wrapper
// sees only a URL and headers). So the credential rate limit and the daily workspace quota are charged here, before the
// attempt is queued behind the process-wide concurrency limiter. A refusal is thrown as an `LbError` and reaches the
// agent as a tool error with a hint, not as an HTTP error.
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

export interface TenantLimiterDeps {
  readonly pool: LimiterPool;
  readonly rate: RateLimiter;
  readonly storage: Pick<Storage, 'addUsage' | 'getUsage'>;
  readonly clock: Clock;
  readonly workspace: Pick<WorkspaceRow, 'id' | 'name' | 'dailyQuota'>;
}

/** Wraps the shared per-credential concurrency pool with the credential rate limit and the workspace daily quota. */
export function tenantLimiters(deps: TenantLimiterDeps): LimiterSource {
  const admit = async (credentialId: string): Promise<void> => {
    const now = deps.clock.now();
    const day = utcDay(now);
    const quota = deps.workspace.dailyQuota;
    if (quota !== null) {
      const used = (await deps.storage.getUsage(deps.workspace.id, day)).upstreamRequests;
      if (used >= quota) {
        throw new LbError(
          ErrorCode.BudgetExhausted,
          `The daily limit of ${quota} upstream requests for workspace "${deps.workspace.name}" is used up.`,
          {
            hint: 'The count restarts at 00:00 UTC. Ask an administrator to raise the workspace quota, or wait.',
            details: { dailyQuota: quota, usedToday: used },
            localDetails: true,
          },
        );
      }
    }
    const decision = deps.rate.take(`credential:${credentialId}`, 1, now);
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
    await deps.storage.addUsage(deps.workspace.id, day, 0, 1);
  };
  return {
    for(credentialId: string): Limiter {
      const inner = deps.pool.for(credentialId);
      return {
        async run<T>(task: () => Promise<T>): Promise<T> {
          await admit(credentialId);
          return inner.run(task);
        },
      };
    },
  };
}
