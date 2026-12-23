// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/usage` (owners and admins): calls and upstream requests per workspace and day for the last 30 days, against
// the workspace's daily quota (a `<meter>` and the percentage in words, no script, no inline style), and per tool.
// Days are UTC. Names come from one workspace lookup per page.
import type { Hono } from 'hono';
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Badge,
  Button,
  Card,
  DataTable,
  EmptyState,
  FormErrors,
  Layout,
  QueryForm,
  SelectField,
} from '../components.tsx';
import type { UiKit } from '../kit.ts';
import { PICKER_SIZE, readPicker } from './shared.tsx';

const USAGE = '/admin/usage';
const DAYS = 30;
const DAY_MS = 86_400_000;
/** Most per-day rows drawn; the totals above them always cover the whole range. */
const MAX_ROWS = 300;

interface WorkspaceItem {
  readonly id: string;
  readonly name: string;
  readonly dailyQuota: number | null;
}
interface UsageItem {
  readonly workspaceId: string;
  readonly day: string;
  readonly calls: number;
  readonly upstreamRequests: number;
}
interface ToolItem extends UsageItem {
  readonly tool: string;
}
interface UserItem extends UsageItem {
  readonly userId: string;
  readonly userName: string;
}
interface GrantItem {
  readonly workspaceId: string;
  readonly userId: string;
  readonly dailyQuota: number | null;
}

const asItems = <T,>(body: unknown): T[] => {
  const items = (body as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as T[]) : [];
};

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The share of the quota used, in whole percent; null without a quota. */
const percent = (used: number, quota: number | null): number | null =>
  quota === null || quota <= 0 ? null : Math.round((used / quota) * 100);

function Quota(props: { readonly used: number; readonly quota: number | null }): JSX.Element {
  const pct = percent(props.used, props.quota);
  if (props.quota === null || pct === null) return <span>{`${props.used} (no daily quota)`}</span>;
  return (
    <span class="quota">
      <meter
        min={0}
        max={props.quota}
        value={Math.min(props.used, props.quota)}
        aria-label="Share of the daily quota"
      >
        {`${pct}%`}
      </meter>{' '}
      {`${props.used} of ${props.quota} (${pct}%)`}{' '}
      {props.used >= props.quota ? <Badge tone="error">quota used up</Badge> : null}
    </span>
  );
}

export function registerUsage(ui: Hono, kit: UiKit): void {
  ui.get(
    '/usage',
    kit.page('admin', async (c, page) => {
      const wanted = (c.req.query('workspace') ?? '').trim();
      const today = dayOf(kit.deps.now());
      const from = dayOf(kit.deps.now() - (DAYS - 1) * DAY_MS);
      const list = await readPicker<WorkspaceItem>(kit, c, '/admin/v1/workspaces');
      const selected = list.find((w) => w.id === wanted);
      const unknown = wanted !== '' && selected === undefined;
      const query = new URLSearchParams({ from, to: today });
      if (selected !== undefined) query.set('workspace', selected.id);
      const [daily, tools, users, grants] = await Promise.all([
        kit.api(c, 'GET', `/admin/v1/usage?${query}`),
        kit.api(c, 'GET', `/admin/v1/usage/tools?${query}`),
        kit.api(c, 'GET', `/admin/v1/usage/users?${query}`),
        kit.api(c, 'GET', `/admin/v1/grants${selected === undefined ? '' : `?workspaceId=${selected.id}`}`),
      ]);
      for (const r of [daily, tools, users, grants])
        if (r.status === 401 || r.status === 403) return kit.fail(c, r, USAGE);
      const picker = (
        <QueryForm action={USAGE} label="Choose a workspace">
          <SelectField
            name="workspace"
            label="Workspace"
            value={selected?.id ?? ''}
            options={[
              { value: '', label: 'All workspaces' },
              ...list.map((w) => ({ value: w.id, label: w.name })),
            ]}
            hint={list.length >= PICKER_SIZE ? 'The first 200 workspaces, by id.' : undefined}
          />
          <Button>Show</Button>
        </QueryForm>
      );
      if ([daily, tools, users, grants].some((r) => r.status !== 200)) {
        return page.html(
          <Layout title="Usage" panel={page.panel} current={USAGE} flash={page.flash}>
            {picker}
            <EmptyState message="Usage could not be read. Try again in a moment." />
          </Layout>,
          502,
        );
      }
      const name = new Map(list.map((w) => [w.id, w.name]));
      const quota = new Map(list.map((w) => [w.id, w.dailyQuota]));
      const label = (id: string): string => name.get(id) ?? `${id} (deleted)`;
      const dayItems = asItems<UsageItem>(daily.body);
      const toolItems = asItems<ToolItem>(tools.body);
      const userItems = asItems<UserItem>(users.body);
      const grantQuota = new Map(
        asItems<GrantItem>(grants.body).map((g) => [`${g.workspaceId}/${g.userId}`, g.dailyQuota]),
      );
      // Newest day first, then by workspace and person.
      const userRows = [...userItems].sort(
        (a, b) =>
          b.day.localeCompare(a.day) ||
          label(a.workspaceId).localeCompare(label(b.workspaceId)) ||
          a.userName.localeCompare(b.userName),
      );
      const shown = selected === undefined ? list : [selected];
      const todayOf = new Map(dayItems.filter((u) => u.day === today).map((u) => [u.workspaceId, u]));

      // Newest day first; inside a day, by workspace name.
      const rows = [...dayItems].sort(
        (a, b) => b.day.localeCompare(a.day) || label(a.workspaceId).localeCompare(label(b.workspaceId)),
      );
      const totalCalls = dayItems.reduce((n, u) => n + u.calls, 0);
      const totalUpstream = dayItems.reduce((n, u) => n + u.upstreamRequests, 0);

      const perTool = new Map<string, { calls: number; upstreamRequests: number }>();
      for (const t of toolItems) {
        const sum = perTool.get(t.tool) ?? { calls: 0, upstreamRequests: 0 };
        sum.calls += t.calls;
        sum.upstreamRequests += t.upstreamRequests;
        perTool.set(t.tool, sum);
      }
      const toolTotals = [...perTool].sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]));
      const toolRows = [...toolItems].sort(
        (a, b) =>
          b.day.localeCompare(a.day) ||
          label(a.workspaceId).localeCompare(label(b.workspaceId)) ||
          a.tool.localeCompare(b.tool),
      );

      return page.html(
        <Layout title="Usage" panel={page.panel} current={USAGE} flash={page.flash}>
          <p>
            {`Calls and upstream requests from ${from} to ${today} (UTC days). A workspace with a daily quota stops at the quota; the count restarts at 00:00 UTC.`}
          </p>
          {unknown ? <FormErrors message="That workspace was not found; all workspaces are shown." /> : null}
          {picker}
          <Card id="usage-today" title="Today">
            <DataTable
              caption={`Today, ${today}`}
              rows={shown}
              empty="There are no workspaces yet."
              columns={[
                { header: 'Workspace', cell: (w) => w.name },
                { header: 'Calls', cell: (w) => String(todayOf.get(w.id)?.calls ?? 0) },
                {
                  header: 'Upstream requests',
                  cell: (w) => <Quota used={todayOf.get(w.id)?.upstreamRequests ?? 0} quota={w.dailyQuota} />,
                },
              ]}
            />
          </Card>
          <Card id="usage-days" title="Per day">
            <p>{`In these ${DAYS} days: ${totalCalls} calls and ${totalUpstream} upstream requests.`}</p>
            <DataTable
              caption="Calls and upstream requests per day"
              rows={rows.slice(0, MAX_ROWS)}
              empty="No calls in this range."
              columns={[
                { header: 'Day', cell: (u) => u.day },
                ...(selected === undefined
                  ? [{ header: 'Workspace', cell: (u: UsageItem) => label(u.workspaceId) }]
                  : []),
                { header: 'Calls', cell: (u) => String(u.calls) },
                {
                  header: 'Upstream requests',
                  cell: (u) => <Quota used={u.upstreamRequests} quota={quota.get(u.workspaceId) ?? null} />,
                },
              ]}
            />
            {rows.length > MAX_ROWS ? (
              <p>{`Showing the newest ${MAX_ROWS} rows. Choose a workspace to narrow it.`}</p>
            ) : null}
          </Card>
          <Card id="usage-people" title="Per person">
            <DataTable
              caption="Calls and upstream requests per person and day"
              rows={userRows.slice(0, MAX_ROWS)}
              empty="No calls in this range. Per-person counts start from the day this version was installed."
              columns={[
                { header: 'Day', cell: (u) => u.day },
                ...(selected === undefined
                  ? [{ header: 'Workspace', cell: (u: UserItem) => label(u.workspaceId) }]
                  : []),
                { header: 'Person', cell: (u) => u.userName },
                { header: 'Calls', cell: (u) => String(u.calls) },
                {
                  header: 'Upstream requests',
                  cell: (u) => (
                    <Quota
                      used={u.upstreamRequests}
                      quota={grantQuota.get(`${u.workspaceId}/${u.userId}`) ?? null}
                    />
                  ),
                },
              ]}
            />
            {userRows.length > MAX_ROWS ? (
              <p>{`Showing the newest ${MAX_ROWS} rows. Choose a workspace to narrow it.`}</p>
            ) : null}
          </Card>
          <Card id="usage-tools" title="Per tool">
            <DataTable
              caption="Calls and upstream requests per tool, whole range"
              rows={toolTotals}
              empty="No tool calls in this range. Per-tool counts start from the day this version was installed."
              columns={[
                { header: 'Tool', cell: ([tool]) => tool },
                { header: 'Calls', cell: ([, v]) => String(v.calls) },
                { header: 'Upstream requests', cell: ([, v]) => String(v.upstreamRequests) },
              ]}
            />
            <details class="row-detail">
              <summary>Per tool and day</summary>
              <DataTable
                caption="Calls and upstream requests per tool and day"
                rows={toolRows.slice(0, MAX_ROWS)}
                empty="No tool calls in this range."
                columns={[
                  { header: 'Day', cell: (t) => t.day },
                  ...(selected === undefined
                    ? [{ header: 'Workspace', cell: (t: ToolItem) => label(t.workspaceId) }]
                    : []),
                  { header: 'Tool', cell: (t) => t.tool },
                  { header: 'Calls', cell: (t) => String(t.calls) },
                  { header: 'Upstream requests', cell: (t) => String(t.upstreamRequests) },
                ]}
              />
              {toolRows.length > MAX_ROWS ? (
                <p>{`Showing the newest ${MAX_ROWS} rows. Choose a workspace to narrow it.`}</p>
              ) : null}
            </details>
          </Card>
        </Layout>,
      );
    }),
  );
}
