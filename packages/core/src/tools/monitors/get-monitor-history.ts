// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { ErrorCode, LbError } from '../../errors.ts';
import type { MonitorFinding, MonitorInfo } from '../../monitors/types.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { formatArg, limitArg } from '../common.ts';
import { isoTime, MONITOR_COLUMNS, monitorHost, monitorRow } from './common.ts';

const finding = (m: MonitorInfo, f: MonitorFinding): Record<string, unknown> => ({
  query: f.query,
  phrase: m.queries[f.query]?.phrase ?? '',
  rule: f.rule,
  sku: f.sku ?? '',
});

export const getMonitorHistory: ToolDefinition = defineTool({
  name: 'get_monitor_history',
  title: 'Get monitor history',
  description:
    'Show the run history of one monitor by id: its queries and earlier runs over time, with what started failing or recovered and when. Get the id from list_monitors. A run with status error checked nothing and is not a regression. Reads stored results only. Not paged.',
  kind: 'read',
  group: 'search',
  cost: 0,
  requires: 'monitors',
  inputSchema: z.object({
    id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .describe('Monitor id from list_monitors.'),
    limit: limitArg(50, 10),
    format: formatArg,
  }),
  async handler(args, ctx) {
    const found = await monitorHost(ctx).history(args.id, args.limit);
    if (found === undefined) {
      throw new LbError(ErrorCode.NotFound, 'There is no such monitor in your scopes.', {
        hint: 'list_monitors shows the monitors you can read.',
      });
    }
    const { monitor, runs } = found;
    const runRows = runs.map((r) => ({
      at: isoTime(r.at),
      status: r.status,
      error: r.errorCode ?? '',
      pass: r.queries.filter((q) => q.status === 'pass').length,
      fail: r.queries.filter((q) => q.status === 'fail').length,
      unknown: r.queries.filter((q) => q.status === 'unknown').length,
      requests: r.requests,
    }));
    const changes = runs.flatMap((r) =>
      r.transitions.map((t) => ({
        at: isoTime(r.at),
        change: t.state,
        ...finding(monitor, t),
        // A run made with other queries names them by number only.
        ...(r.currentQueries ? {} : { phrase: '(older queries)' }),
      })),
    );
    const latest = runs[0];
    const latestRows =
      latest === undefined || !latest.currentQueries
        ? []
        : latest.queries.map((q) => ({
            query: q.query,
            phrase: monitor.queries[q.query]?.phrase ?? '',
            status: q.status,
            total: q.total ?? '',
            expectedRanks: (monitor.queries[q.query]?.expectSkus ?? [])
              .map(
                (sku, i) =>
                  `${sku}: ${q.ranks[i] ?? (q.status === 'unknown' ? 'not checked' : 'not in the checked results')}`,
              )
              .join(', '),
          }));
    return shapeResult(ctx, {
      summary: `Monitor ${args.id}: ${monitor.regressions.length} broken rule(s), ${runs.length} run(s) shown.`,
      notes:
        latest?.status === 'error'
          ? ['The latest run checked nothing (see its error code); it says nothing about search quality.']
          : [],
      format: args.format,
      blocks: [
        { source: 'monitor', rows: [monitorRow(monitor)], columns: MONITOR_COLUMNS },
        ...(monitor.regressions.length > 0
          ? [
              {
                source: 'broken rules',
                rows: monitor.regressions.map((f) => finding(monitor, f)),
                columns: ['query', 'phrase', 'rule', 'sku'],
              },
            ]
          : []),
        {
          source: 'runs',
          rows: runRows,
          columns: ['at', 'status', 'error', 'pass', 'fail', 'unknown', 'requests'],
        },
        ...(changes.length > 0
          ? [
              {
                source: 'changes',
                rows: changes,
                columns: ['at', 'change', 'query', 'phrase', 'rule', 'sku'],
              },
            ]
          : []),
        ...(latestRows.length > 0
          ? [
              {
                source: 'latest run',
                rows: latestRows,
                columns: ['query', 'phrase', 'status', 'total', 'expectedRanks'],
              },
            ]
          : []),
      ],
      structured: { monitor, runs },
    });
  },
});
