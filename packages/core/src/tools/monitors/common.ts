// SPDX-License-Identifier: Apache-2.0
import type { ToolContext } from '../../context.ts';
import { ErrorCode, LbError } from '../../errors.ts';
import type { MonitorHost, MonitorInfo } from '../../monitors/types.ts';

export function monitorHost(ctx: ToolContext): MonitorHost {
  if (ctx.monitors === undefined) {
    throw new LbError(ErrorCode.NotFound, 'This server has no search quality monitors.');
  }
  return ctx.monitors;
}

export const isoTime = (at: number | null): string => (at === null ? '' : new Date(at).toISOString());

export const monitorState = (m: MonitorInfo): string =>
  m.pausedReason !== null ? `paused (${m.pausedReason})` : m.enabled ? 'enabled' : 'disabled';

export const monitorRow = (m: MonitorInfo): Record<string, unknown> => ({
  id: m.id,
  name: m.name,
  scope: m.scope,
  every: m.interval,
  state: monitorState(m),
  lastStatus: m.lastStatus ?? 'never run',
  lastRun: isoTime(m.lastRunAt),
  missedRuns: m.missedRuns,
  queries: m.queries.length,
  regressions: m.regressions.length,
});

export const MONITOR_COLUMNS: string[] = [
  'id',
  'name',
  'scope',
  'every',
  'state',
  'lastStatus',
  'lastRun',
  'missedRuns',
  'queries',
  'regressions',
];
