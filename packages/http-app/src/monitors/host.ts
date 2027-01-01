// SPDX-License-Identifier: Apache-2.0
// `MonitorHost` (ADR-0022) for one MCP caller: the monitors of the workspace they are on whose scope their access
// reaches. Read only; nothing here calls Live Search.

import type { MonitorHost, MonitorInfo, MonitorRunInfo, MonitorRunStatus } from '@livesearch-bridge/core';
import type { MonitorRow, MonitorRunRow, Storage } from '@livesearch-bridge/storage';
import { intervalName, rulesOf, savedCheckOf, stateOf } from './definition.ts';
import { findings, type StoredQuery } from './rules.ts';

export function monitorInfo(row: MonitorRow): MonitorInfo {
  return {
    id: row.id,
    name: row.name,
    scope: row.scopeName,
    interval: intervalName(row.intervalMinutes),
    enabled: row.enabled,
    pausedReason: row.pausedReason,
    lastStatus: row.lastStatus as MonitorRunStatus | null,
    lastRunAt: row.lastRunAt,
    nextRunAt: row.enabled && row.pausedReason === null ? row.nextRunAt : null,
    queries: (savedCheckOf(row)?.queries ?? []).map((q) => ({
      phrase: q.phrase,
      ...(q.category_path === undefined ? {} : { categoryPath: q.category_path }),
      expectSkus: q.expect_skus,
      ...(q.max_rank === undefined ? {} : { maxRank: q.max_rank }),
    })),
    missedRuns: stateOf(row).coverage?.missed ?? 0,
    // Only rules that are still on can be broken.
    regressions: findings(stateOf(row)).filter((f) => {
      const rules = rulesOf(row);
      if (f.rule === 'min_results') return rules.minResults;
      if (f.rule === 'expected_sku') return rules.expectedSkus;
      return rules.countChangePercent !== null;
    }),
  };
}

export function monitorRunInfo(run: MonitorRunRow, monitor: MonitorRow): MonitorRunInfo {
  let result: {
    queries?: StoredQuery[];
    transitions?: MonitorRunInfo['transitions'];
    coverage?: 'lost' | 'restored';
  } = {};
  try {
    result = JSON.parse(run.result) as typeof result;
  } catch {
    // A damaged row reads as an empty run.
  }
  return {
    at: run.at,
    status: run.status as MonitorRunStatus,
    errorCode: run.errorCode,
    requests: run.requests,
    currentQueries: run.inputRevision === monitor.inputRevision,
    queries: (result.queries ?? []).map((q, query) => ({ query, ...q })),
    transitions: result.transitions ?? [],
    ...(result.coverage === undefined ? {} : { coverage: result.coverage }),
  };
}

export function monitorHost(
  storage: Pick<Storage, 'monitors'>,
  workspaceId: string,
  /** The stored scopes of the caller's access. */
  scopeIds: ReadonlySet<string>,
): MonitorHost {
  const visible = (m: MonitorRow): boolean => m.workspaceId === workspaceId && scopeIds.has(m.scopeId);
  // Read once for all calls of one request (the Worker's D1 queries, ADR-0016).
  let read: Promise<MonitorRow[]> | undefined;
  const rows = async (): Promise<MonitorRow[]> => {
    read ??= storage.monitors.list(workspaceId);
    return (await read).filter(visible);
  };
  return {
    async list() {
      return (await rows()).map(monitorInfo);
    },
    async history(id, limit) {
      const row = (await rows()).find((m) => m.id === id);
      if (row === undefined) return undefined;
      const runs = await storage.monitors.runs(id, limit);
      return { monitor: monitorInfo(row), runs: runs.map((r) => monitorRunInfo(r, row)) };
    },
  };
}
