// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge admin monitors <verb>` (ADR-0022): a thin client of `/admin/v1/monitors`. A webhook URL may hold a
// secret in its path, so it comes from the file or from stdin, never from an argument.
import { bool, intFlag, oneArg, type Parsed, str, UsageError } from './args.ts';
import { call } from './client.ts';
import type { Command, Ctx } from './commands.ts';
import { fields, plain, table } from './output.ts';

interface Helpers {
  readonly workspaceId: (ctx: Ctx, ref: string) => Promise<string>;
  readonly fileJson: (ctx: Ctx, p: Parsed) => Record<string, unknown> | undefined;
}

type Monitor = Record<string, unknown> & { id: string };
interface Saved {
  readonly monitor: Monitor;
  readonly webhookSecret: string | null;
}

const FILE_KEYS = ['name', 'scope', 'every', 'queries', 'customerGroup', 'rules', 'webhookUrl'];
const FLAGS = [
  'file',
  'name',
  'scope',
  'every',
  'customer-group',
  'count-change',
  'webhook-url-stdin',
] as const;
const PATH = (id: string): string => `/monitors/${encodeURIComponent(id)}`;

const COLUMNS = ['id', 'name', 'workspaceName', 'scope', 'interval', 'enabled', 'pausedReason', 'lastStatus'];
const DETAIL = [...COLUMNS, 'webhookHost', 'lastRunAt', 'nextRunAt', 'regressions'];

interface Finding {
  readonly query: number;
  readonly rule: string;
  readonly sku?: string;
  readonly state?: string;
}

/** `regressed query 1 expected_sku SKU-1`: queries count from 1 here, as people do. */
const findingText = (f: Finding): string =>
  [f.state, `query ${f.query + 1}`, f.rule, f.sku].filter((x) => x !== undefined).join(' ');

const readable = (m: Monitor): Monitor => ({
  ...m,
  regressions: ((m['regressions'] ?? []) as Finding[]).map(findingText),
});

const secretLines = (saved: Saved): string[] =>
  saved.webhookSecret === null
    ? []
    : ['', 'Webhook signing secret, shown this once. Give it to the receiver:', plain(saved.webhookSecret)];

/** The request body from `--file` and the flags; flags win. */
async function body(ctx: Ctx, p: Parsed, helpers: Helpers): Promise<Record<string, unknown>> {
  const file = helpers.fileJson(ctx, p) ?? {};
  const unknown = Object.keys(file).filter((k) => !FILE_KEYS.includes(k));
  if (unknown.length > 0) throw new UsageError(`--file takes only ${FILE_KEYS.join(', ')}.`);
  const { every, ...rest } = file;
  const out: Record<string, unknown> = { ...rest };
  const interval = str(p, 'every') ?? every;
  if (interval !== undefined) out['interval'] = interval;
  for (const [flag, key] of [
    ['name', 'name'],
    ['scope', 'scope'],
    ['customer-group', 'customerGroup'],
  ] as const) {
    const value = str(p, flag);
    if (value !== undefined) out[key] = value;
  }
  const percent = intFlag(p, 'count-change', 1, 1000);
  if (percent !== undefined) {
    out['rules'] = { ...(out['rules'] as object | undefined), countChangePercent: percent };
  }
  if (bool(p, 'webhook-url-stdin')) out['webhookUrl'] = (await ctx.secrets.readStdin()).trim();
  return out;
}

export function monitorCommands(helpers: Helpers): Record<string, Command> {
  return {
    'monitors list': {
      flags: ['workspace'],
      usage: 'monitors list [--workspace <name|id>]',
      async run(p, ctx) {
        const ref = str(p, 'workspace');
        const query =
          ref === undefined ? '' : `?workspaceId=${encodeURIComponent(await helpers.workspaceId(ctx, ref))}`;
        const data = (await call(ctx.client, 'GET', `/monitors${query}`)) as { items: Monitor[] };
        ctx.out.result(data, () => table(data.items, COLUMNS));
        return undefined;
      },
    },
    'monitors get': {
      flags: [],
      usage: 'monitors get <id>',
      async run(p, ctx) {
        const data = (await call(ctx.client, 'GET', PATH(oneArg(p, 'monitor id')))) as Monitor;
        ctx.out.result(data, () => fields(readable(data), DETAIL));
        return undefined;
      },
    },
    'monitors create': {
      flags: ['workspace', 'disable', ...FLAGS],
      usage:
        'monitors create --workspace <name|id> --scope <name> --name <n> --every 1h|6h|12h|24h|7d --file monitor.json [--count-change <percent>] [--webhook-url-stdin] [--disable]',
      async run(p, ctx) {
        const ref = str(p, 'workspace');
        if (ref === undefined) throw new UsageError('--workspace is required.');
        const data = (await call(ctx.client, 'POST', '/monitors', {
          ...(await body(ctx, p, helpers)),
          workspaceId: await helpers.workspaceId(ctx, ref),
          ...(bool(p, 'disable') ? { enabled: false } : {}),
        })) as Saved;
        ctx.out.result(data, () => [...fields(readable(data.monitor), DETAIL), ...secretLines(data)]);
        return undefined;
      },
    },
    'monitors update': {
      flags: ['enable', 'disable', 'reset-baseline', 'no-webhook', ...FLAGS],
      usage:
        'monitors update <id> [--file monitor.json] [--name ...] [--scope ...] [--every ...] [--count-change <percent>] [--webhook-url-stdin | --no-webhook] [--enable|--disable] [--reset-baseline]',
      async run(p, ctx) {
        const id = oneArg(p, 'monitor id');
        if (bool(p, 'disable') && bool(p, 'enable')) throw new UsageError('Choose --disable or --enable.');
        const patch = await body(ctx, p, helpers);
        if (bool(p, 'enable')) patch['enabled'] = true;
        if (bool(p, 'disable')) patch['enabled'] = false;
        if (bool(p, 'reset-baseline')) patch['resetBaseline'] = true;
        if (bool(p, 'no-webhook')) patch['webhookUrl'] = null;
        if (Object.keys(patch).length === 0) throw new UsageError('Nothing to change.');
        const data = (await call(ctx.client, 'PATCH', PATH(id), patch)) as Saved;
        ctx.out.result(data, () => [...fields(readable(data.monitor), DETAIL), ...secretLines(data)]);
        return undefined;
      },
    },
    'monitors delete': {
      flags: [],
      usage: 'monitors delete <id>',
      async run(p, ctx) {
        await call(ctx.client, 'DELETE', PATH(oneArg(p, 'monitor id')));
        ctx.out.result({ ok: true }, () => ['Monitor deleted.']);
        return undefined;
      },
    },
    'monitors history': {
      flags: ['limit'],
      usage: 'monitors history <id> [--limit N]',
      async run(p, ctx) {
        const limit = intFlag(p, 'limit', 1, 200);
        const query = limit === undefined ? '' : `?limit=${limit}`;
        const data = (await call(ctx.client, 'GET', `${PATH(oneArg(p, 'monitor id'))}/runs${query}`)) as {
          items: Array<Record<string, unknown>>;
        };
        ctx.out.result(data, () =>
          table(
            data.items.map((r) => ({
              ...r,
              transitions: ((r['transitions'] ?? []) as Finding[]).map(findingText),
              delivery: (r['delivery'] as { status?: string } | null)?.status ?? null,
            })),
            ['at', 'status', 'errorCode', 'requests', 'transitions', 'delivery'],
          ),
        );
        return undefined;
      },
    },
    'monitors rotate-secret': {
      flags: [],
      usage: 'monitors rotate-secret <id>',
      async run(p, ctx) {
        const data = (await call(ctx.client, 'POST', `${PATH(oneArg(p, 'monitor id'))}/webhook-secret`)) as {
          webhookSecret: string;
        };
        ctx.out.result(data, () => [
          'New webhook signing secret, shown this once:',
          plain(data.webhookSecret),
        ]);
        return undefined;
      },
    },
  };
}
