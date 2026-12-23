// SPDX-License-Identifier: Apache-2.0
// The tool context of the team server, built the same way for an MCP call and for a change approved on the panel page
// (ADR-0021): the same budget, limiters, quota, admin tokens and write host.
import type { EffectiveAccess } from '@livesearch-bridge/auth';
import {
  type AdminTokenCache,
  createBudget,
  DEFAULT_WRITES_PER_HOUR,
  type LimiterPool,
  type MonitorHost,
  newRequestId,
  type ResponseCache,
  type ScopeSet,
  type ToolContext,
  type WriteHost,
} from '@livesearch-bridge/core';
import { type ChangeAuditContext, changeStore } from '@livesearch-bridge/storage';
import type { AppDeps } from './deps.ts';
import type { CountingLimiterSource } from './tenant.ts';

export interface SharedMcpServices {
  readonly pool: LimiterPool;
  readonly adminTokens: AdminTokenCache;
  readonly responseCache: ResponseCache | undefined;
}

/** What one call needs from its request. */
export interface CallState {
  /** The HTTP request's id, for logs. */
  readonly requestId: string;
  readonly access: EffectiveAccess;
  readonly scopes: ScopeSet;
  readonly limiters: CountingLimiterSource;
  /** The caller's own upstream requests today, for `whoami`. */
  readonly grantUsedToday?: number;
  readonly hiddenWithoutAdmin: readonly string[];
  readonly usedToday: number;
  /** Set when the caller may write (ADR-0021). */
  readonly writes?: WriteHost | undefined;
  /** The monitors the caller may read (ADR-0022). */
  readonly monitors?: MonitorHost | undefined;
}

export function toolContext(deps: AppDeps, shared: SharedMcpServices, state: CallState): ToolContext {
  // Attempts admitted by the limiters, per call: what billing and the audit row count (an attempt the request
  // ceiling, the rate limit or the quota refused spent the call's budget but never reached upstream).
  let admitted = 0;
  return {
    requestId: newRequestId(deps.random),
    clock: deps.clock,
    random: deps.random,
    logger: deps.logger.child({ httpRequestId: state.requestId, workspace: state.access.workspace.name }),
    budget: createBudget(state.access.callBudget),
    limits: { ...deps.limits, callBudget: state.access.callBudget },
    scopes: state.scopes,
    services: {
      fetch: deps.fetch,
      limiters: state.limiters.forCall(() => {
        admitted++;
      }),
      ...(shared.responseCache === undefined ? {} : { responseCache: shared.responseCache }),
      adminTokens: shared.adminTokens,
      ...(deps.telemetry === undefined ? {} : { telemetry: deps.telemetry }),
    },
    grantedTools: [],
    hiddenByBudget: state.access.hiddenByBudget,
    hiddenWithoutAdmin: state.hiddenWithoutAdmin,
    tenant: {
      workspace: state.access.workspace.name,
      callBudget: state.access.callBudget,
      dailyQuota: state.access.dailyQuota,
      usedToday: state.usedToday,
      grantDailyQuota: state.access.grantDailyQuota,
      grantUsedToday: state.grantUsedToday ?? 0,
    },
    ...(state.writes === undefined ? {} : { writes: state.writes }),
    ...(state.monitors === undefined ? {} : { monitors: state.monitors }),
    ...(deps.endpointOverride === undefined ? {} : { endpointOverride: deps.endpointOverride }),
    admittedRequests: () => admitted,
  };
}

/** The approval page of a change; undefined when this server has no panel. */
export function changePageUrl(deps: AppDeps): ((id: string) => string) | undefined {
  if (deps.identity === undefined || deps.adminRoutes === undefined) return undefined;
  const { publicUrl } = deps.identity;
  const base = publicUrl.endsWith('/') ? publicUrl : `${publicUrl}/`;
  return (id) => `${base}admin/changes/${id}`;
}

/** The write host of one person in one workspace (its policy is not `off`; the caller checked their access). */
export function writeHost(
  deps: AppDeps,
  access: EffectiveAccess,
  audit: ChangeAuditContext,
  /** False: this credential was not allowed to approve in the client (an OAuth connection that consented to less). */
  mayPrompt = true,
): WriteHost | undefined {
  if (access.writePolicy === 'off') return undefined;
  const pageUrl = changePageUrl(deps);
  return {
    store: changeStore(deps.storage, () => audit),
    actor: access.user.id,
    workspaceId: access.workspace.id,
    // The client's prompt counts only under `requester-prompt`: the server cannot tell it from a person (ADR-0021).
    policy: access.writePolicy === 'second-person' ? 'second-person' : 'requester',
    prompts: mayPrompt && access.writePolicy === 'requester-prompt',
    perHour: deps.writesPerHour ?? DEFAULT_WRITES_PER_HOUR,
    ...(pageUrl === undefined ? {} : { pageUrl }),
  };
}
