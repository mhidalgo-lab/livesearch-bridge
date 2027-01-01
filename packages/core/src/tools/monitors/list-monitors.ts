// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { formatArg } from '../common.ts';
import { MONITOR_COLUMNS, monitorHost, monitorRow } from './common.ts';

export const listMonitors: ToolDefinition = defineTool({
  name: 'list_monitors',
  title: 'List search monitors',
  description:
    'List the scheduled search monitors set up here: which are paused or broken, is any reporting a regression right now, with schedule and last run status. Use get_monitor_history for details. No Live Search requests. Not paged.',
  kind: 'read',
  group: 'search',
  cost: 0,
  requires: 'monitors',
  inputSchema: z.object({ format: formatArg }),
  async handler(args, ctx) {
    const monitors = await monitorHost(ctx).list();
    const regressed = monitors.filter((m) => m.regressions.length > 0).length;
    const missing = monitors.filter((m) => m.missedRuns > 0).length;
    const paused = monitors.filter((m) => m.pausedReason !== null).length;
    return shapeResult(ctx, {
      summary: `${monitors.length} monitor(s), ${regressed} with a broken rule, ${missing} whose last run did not check everything, ${paused} paused.`,
      notes:
        monitors.length === 0
          ? ['An administrator of this server creates monitors (admin panel, admin CLI or admin API).']
          : [],
      format: args.format,
      blocks: [{ source: 'monitors', rows: monitors.map(monitorRow), columns: MONITOR_COLUMNS }],
      structured: { monitors },
    });
  },
});
