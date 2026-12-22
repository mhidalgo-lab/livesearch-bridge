// SPDX-License-Identifier: Apache-2.0
// Applying a change somebody approved on the panel page (ADR-0021). The admin API has decided who may; this builds the
// context of an MCP call for the approver and hands the change to core, the one place that sends a mutation.
import { buildScopes, type EffectiveAccess } from '@livesearch-bridge/auth';
import {
  type ApplyResult,
  applyChange,
  type ChangeRecord,
  isLbError,
  type WriteHost,
} from '@livesearch-bridge/core';
import { utcDay } from './audit.ts';
import { type SharedMcpServices, toolContext, writeHost } from './call-context.ts';
import type { AppDeps } from './deps.ts';
import { createRequestBudget, tenantLimiters } from './tenant.ts';

export interface ApproveInput {
  readonly change: ChangeRecord;
  /** The approver's access now: the change's scope is in it. */
  readonly access: EffectiveAccess;
  readonly sessionId: string;
  readonly requestId: string;
}

export interface Approval {
  readonly result: ApplyResult | undefined;
  /** True when this call claimed the change: it is finished (or will read as `unknown`), whatever `error` says. */
  readonly claimed: boolean;
  readonly error: unknown;
}

export type ChangeRuntime = (input: ApproveInput) => Promise<Approval>;

export function changeRuntime(deps: AppDeps, shared: SharedMcpServices): ChangeRuntime {
  return async ({ change, access, sessionId, requestId }) => {
    const approver = access.user.id;
    const audit = { requestId, userId: approver, tokenId: null, connectionId: null, sessionId };
    const host = writeHost(deps, access, audit) as WriteHost;
    let claimed = false;
    const watched: WriteHost = {
      ...host,
      store: {
        ...host.store,
        claim: async (input) => {
          const answer = await host.store.claim(input);
          claimed = answer === 'ok';
          return answer;
        },
      },
    };
    const started = deps.clock.now();
    let admitted = 0;
    let result: ApplyResult | undefined;
    let error: unknown;
    try {
      const scopes = await buildScopes({ ...access, personalScopes: [] }, deps.ring, {
        onSkippedAdmin: (scope, reason) =>
          deps.logger.warn('admin credential skipped', {
            requestId,
            workspace: access.workspace.name,
            scope,
            reason,
          }),
      });
      const ctx = toolContext(deps, shared, {
        requestId,
        access,
        scopes,
        limiters: tenantLimiters({
          pool: shared.pool,
          rate: deps.rateLimiter,
          storage: deps.storage,
          clock: deps.clock,
          workspace: access.workspace,
          ...(deps.requestBudget === undefined
            ? {}
            : { requestBudget: createRequestBudget(deps.requestBudget) }),
          memberUserId: approver,
        }),
        hiddenWithoutAdmin: [],
        usedToday: 0,
        writes: watched,
      });
      try {
        result = await applyChange(ctx, watched, change, { by: approver, via: 'page' });
      } finally {
        admitted = ctx.admittedRequests?.() ?? 0;
      }
    } catch (caught) {
      error = caught;
    }
    // The upstream requests count like a tool call's: one audit row of the tool and the day's counters.
    if (claimed) {
      const at = deps.clock.now();
      try {
        await deps.storage.recordToolCall(
          {
            ...audit,
            at,
            workspaceId: access.workspace.id,
            scopes: [change.scopeName],
            action: 'tool',
            name: change.tool,
            target: change.id,
            argNames: [],
            upstreamRequests: admitted,
            durationMs: Math.max(0, at - started),
            outcome: result?.outcome ?? (isLbError(error) ? error.code : 'LB_INTERNAL'),
            keyFingerprint: null,
          },
          {
            workspaceId: access.workspace.id,
            day: utcDay(at),
            calls: 1,
            // With a quota the attempts were counted one by one when they were admitted.
            upstreamRequests: access.dailyQuota === null ? admitted : 0,
          },
        );
      } catch (failure) {
        deps.logger.error('audit write failed', {
          requestId,
          error: failure instanceof Error ? failure.name : typeof failure,
        });
      }
    }
    return { result, claimed, error };
  };
}
