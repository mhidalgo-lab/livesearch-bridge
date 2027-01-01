// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/monitors`: search quality monitors (ADR-0022). Phrases, category paths and SKUs are untrusted text: they are
// rendered as text only, and Hono escapes them. A webhook URL goes to the admin API and is never shown again; only its
// host is. A new signing secret is shown once, on the page that made it.
import type { Hono } from 'hono';
import {
  Badge,
  Button,
  Card,
  ConfirmAction,
  DataTable,
  Facts,
  Form,
  SecretOnce,
  SelectField,
  TextAreaField,
  TextField,
  Time,
} from '../components.tsx';
import type { UiKit, VerifiedForm } from '../kit.ts';
import { htmlResponse } from '../pages.tsx';
import {
  type ApiWorkspace,
  confirmed,
  field,
  optional,
  readOne,
  readPicker,
  rejected,
  Screen,
  whole,
} from './shared.tsx';

const BASE = '/admin/monitors';
const API = '/admin/v1/monitors';

interface ApiFinding {
  readonly query: number;
  readonly rule: string;
  readonly sku?: string;
  readonly state?: string;
}

export interface ApiMonitor {
  readonly id: string;
  readonly workspaceName: string;
  readonly scope: string;
  readonly name: string;
  readonly interval: string;
  readonly queries: ReadonlyArray<{ readonly phrase: string; readonly category_path?: string }>;
  readonly rules: {
    readonly minResults: boolean;
    readonly expectedSkus: boolean;
    readonly countChangePercent: number | null;
  };
  readonly enabled: boolean;
  readonly pausedReason: string | null;
  readonly pausedText: string | null;
  readonly webhookHost: string | null;
  readonly lastStatus: string | null;
  readonly missedRuns: number;
  readonly lastRunAt: number | null;
  readonly nextRunAt: number | null;
  readonly regressions: readonly ApiFinding[];
}

interface ApiRun {
  readonly id: string;
  readonly at: number;
  readonly status: string;
  readonly errorCode: string | null;
  readonly requests: number;
  readonly queries: ReadonlyArray<{ readonly total: number | null; readonly status: string }>;
  readonly transitions: readonly ApiFinding[];
  readonly delivery: { readonly status: string; readonly code: string } | null;
}

const RULES: Readonly<Record<string, string>> = {
  min_results: 'too few results',
  expected_sku: 'expected SKU missing or too low',
  count_change: 'result count changed',
};
const INTERVALS = ['1h', '6h', '12h', '24h', '7d'].map((value) => ({ value, label: `Every ${value}` }));
const QUERIES_HINT =
  'A JSON list, as the queries argument of check_search_queries: [{"phrase": "tent", "expect_skus": ["SKU-1"], "max_rank": 5}]';

function State(props: { readonly monitor: ApiMonitor }) {
  const m = props.monitor;
  if (m.pausedReason !== null) return <Badge tone="error">paused</Badge>;
  if (!m.enabled) return <Badge tone="muted">disabled</Badge>;
  return <Badge tone="ok">enabled</Badge>;
}

function Result(props: { readonly status: string | null }) {
  const s = props.status;
  if (s === null) return <span>not run yet</span>;
  const tone = s === 'ok' ? 'ok' : s === 'regressed' ? 'error' : 'muted';
  return <Badge tone={tone}>{s === 'error' ? 'unknown (error)' : s}</Badge>;
}

const findingText = (m: ApiMonitor, f: ApiFinding) => (
  <li>
    {f.state === undefined ? '' : `${f.state}: `}
    <bdi>{m.queries[f.query]?.phrase ?? `query ${f.query + 1}`}</bdi>
    {`: ${RULES[f.rule] ?? f.rule}`}
    {f.sku === undefined ? null : (
      <>
        {' '}
        <code>
          <bdi>{f.sku}</bdi>
        </code>
      </>
    )}
  </li>
);

/** The submitted queries, or undefined when the text is not a JSON list (the API then says what is wrong). */
function queriesField(form: VerifiedForm): unknown {
  try {
    return JSON.parse(field(form, 'queries')) as unknown;
  } catch {
    return [];
  }
}

export function registerMonitors(ui: Hono, kit: UiKit): void {
  type Panel = Parameters<typeof Screen>[0]['panel'];
  type Extra = {
    flash?: Parameters<typeof Screen>[0]['flash'];
    errors?: Parameters<typeof Screen>[0]['errors'];
    values?: Record<string, string>;
    secret?: string | null;
  };

  const secretCard = (secret: string | null | undefined) =>
    secret ? (
      <Card id="secret" title="Webhook signing secret">
        <p>Shown this once. Give it to the receiver, which checks the signature with it.</p>
        <SecretOnce id="webhook-secret" label="Secret" value={secret} />
      </Card>
    ) : null;

  const listPage = (
    panel: Panel,
    data: { items: readonly ApiMonitor[]; webhookHosts: readonly string[] },
    workspaces: readonly ApiWorkspace[],
    extra: Extra,
  ) => (
    <Screen title="Monitors" panel={panel} current={BASE} flash={extra.flash} errors={extra.errors}>
      <p>
        A monitor runs a saved query check in one scope of a workspace on a schedule, and reports when a query
        starts or stops failing. Its runs count against the workspace's limits and daily quota.
      </p>
      <DataTable<ApiMonitor>
        caption="Monitors"
        empty="No monitors yet. Add the first one below."
        rows={data.items}
        columns={[
          {
            header: 'Name',
            cell: (m) => (
              <a href={`${BASE}/${encodeURIComponent(m.id)}`}>
                <bdi>{m.name}</bdi>
              </a>
            ),
          },
          { header: 'Workspace', cell: (m) => m.workspaceName },
          { header: 'Scope', cell: (m) => m.scope },
          { header: 'Every', cell: (m) => m.interval },
          { header: 'State', cell: (m) => <State monitor={m} /> },
          { header: 'Last result', cell: (m) => <Result status={m.lastStatus} /> },
          { header: 'Last run', cell: (m) => (m.lastRunAt === null ? 'never' : <Time at={m.lastRunAt} />) },
        ]}
      />
      <Card id="new-monitor" title="Add a monitor">
        <Form action={BASE} csrf={panel.csrfToken} label="Add a monitor">
          <TextField name="name" label="Name" required maxlength={64} value={extra.values?.['name']} />
          <SelectField
            name="workspaceId"
            label="Workspace"
            required
            value={extra.values?.['workspaceId']}
            options={workspaces
              .filter((w) => w.mode === 'stored')
              .map((w) => ({ value: w.id, label: w.name }))}
          />
          <TextField
            name="scope"
            label="Scope"
            required
            maxlength={32}
            value={extra.values?.['scope']}
            hint="The name of a scope of that workspace."
          />
          <SelectField
            name="interval"
            label="Schedule"
            value={extra.values?.['interval'] ?? '24h'}
            options={INTERVALS}
          />
          <TextAreaField
            name="queries"
            label="Queries"
            required
            rows={8}
            spellcheck={false}
            value={extra.values?.['queries']}
            hint={QUERIES_HINT}
          />
          <TextField
            name="countChangePercent"
            label="Report a result count change above (percent, optional)"
            inputmode="numeric"
            value={extra.values?.['countChangePercent']}
          />
          {data.webhookHosts.length === 0 ? (
            <p class="hint">Webhooks are off: the operator sets LB_WEBHOOK_HOSTS.</p>
          ) : (
            <TextField
              name="webhookUrl"
              label="Webhook URL (optional)"
              type="password"
              maxlength={1024}
              hint={`https, on one of: ${data.webhookHosts.join(', ')}. Sealed and never shown again. Asks for a recent sign-in.`}
            />
          )}
          <Button>Add monitor</Button>
        </Form>
      </Card>
    </Screen>
  );

  const detailPage = (panel: Panel, m: ApiMonitor, runs: readonly ApiRun[], extra: Extra) => {
    const here = `${BASE}/${encodeURIComponent(m.id)}`;
    return (
      <Screen
        title={`Monitor ${m.name}`}
        panel={panel}
        current={BASE}
        flash={extra.flash}
        errors={extra.errors}
      >
        {secretCard(extra.secret)}
        <Card id="facts" title="Status">
          {m.pausedText === null ? null : (
            <p>{`Paused: ${m.pausedText} Enable it again when that is fixed.`}</p>
          )}
          <Facts
            items={[
              ['Workspace', m.workspaceName],
              ['Scope', m.scope],
              ['Every', m.interval],
              ['State', <State monitor={m} />],
              ['Last result', <Result status={m.lastStatus} />],
              ['Runs in a row that missed something', String(m.missedRuns)],
              ['Last run', m.lastRunAt === null ? 'never' : <Time at={m.lastRunAt} />],
              ['Next run', m.nextRunAt === null ? 'none' : <Time at={m.nextRunAt} />],
              ['Webhook host', m.webhookHost ?? 'none'],
              [
                'Count change rule',
                m.rules.countChangePercent === null ? 'off' : `above ${m.rules.countChangePercent}%`,
              ],
            ]}
          />
          {m.regressions.length === 0 ? (
            <p>No broken rule.</p>
          ) : (
            <ul>{m.regressions.map((f) => findingText(m, f))}</ul>
          )}
        </Card>
        <DataTable<ApiRun>
          caption="History"
          empty="No runs yet."
          rows={runs}
          columns={[
            { header: 'At', cell: (r) => <Time at={r.at} /> },
            { header: 'Result', cell: (r) => <Result status={r.status} /> },
            { header: 'Counts', cell: (r) => r.queries.map((q) => q.total ?? '?').join(', ') },
            {
              header: 'Changes',
              cell: (r) =>
                r.transitions.length === 0 ? '' : <ul>{r.transitions.map((f) => findingText(m, f))}</ul>,
            },
            { header: 'Error', cell: (r) => r.errorCode ?? '' },
            { header: 'Webhook', cell: (r) => (r.delivery === null ? '' : r.delivery.status) },
          ]}
        />
        <Card id="actions" title="Change">
          <Form action={`${here}/enabled`} csrf={panel.csrfToken} label="Enable or disable">
            <input type="hidden" name="enabled" value={m.enabled && m.pausedReason === null ? 'no' : 'yes'} />
            <Button variant="secondary">{m.enabled && m.pausedReason === null ? 'Disable' : 'Enable'}</Button>
          </Form>
          {m.webhookHost === null ? null : (
            <ConfirmAction
              action={`${here}/secret`}
              csrf={panel.csrfToken}
              summary="Make a new webhook secret"
              confirm="Replace the secret"
            />
          )}
          <ConfirmAction
            action={`${here}/delete`}
            csrf={panel.csrfToken}
            summary="Delete this monitor and its history"
            confirm="Delete monitor"
          />
        </Card>
        <p>
          <a href={BASE}>Back to monitors</a>
        </p>
      </Screen>
    );
  };

  type List = { items: ApiMonitor[]; webhookHosts: string[] };

  ui.get(
    '/monitors',
    kit.page('admin', async (c, page) => {
      const data = await readOne<List>(kit, c, API, '/admin');
      if (data instanceof Response) return data;
      const workspaces = await readPicker<ApiWorkspace>(kit, c, '/admin/v1/workspaces');
      return page.html(listPage(page.panel, data, workspaces, { flash: page.flash }));
    }),
  );

  ui.post(
    '/monitors',
    kit.form('admin', async (c, form) => {
      const webhookUrl = optional(form, 'webhookUrl');
      const percent = whole(form, 'countChangePercent');
      const result = await kit.api(
        c,
        'POST',
        API,
        {
          name: field(form, 'name'),
          workspaceId: field(form, 'workspaceId'),
          scope: field(form, 'scope'),
          interval: field(form, 'interval'),
          queries: queriesField(form),
          ...(percent === undefined ? {} : { rules: { countChangePercent: percent } }),
          ...(webhookUrl === undefined ? {} : { webhookUrl }),
        },
        form,
      );
      if (result.status !== 201) {
        const data = await readOne<List>(kit, c, API, BASE);
        if (data instanceof Response) return data;
        const workspaces = await readPicker<ApiWorkspace>(kit, c, '/admin/v1/workspaces');
        const values = Object.fromEntries(
          ['name', 'workspaceId', 'scope', 'interval', 'queries', 'countChangePercent'].map((k) => [
            k,
            field(form, k),
          ]),
        );
        return rejected(kit, c, result, BASE, (errors) =>
          listPage(form.panel, data, workspaces, { errors, values }),
        );
      }
      const saved = result.body as { monitor: ApiMonitor; webhookSecret: string | null };
      // The secret is answered in this page and nowhere else, so there is no redirect for it.
      if (saved.webhookSecret !== null) {
        return htmlResponse(
          detailPage(form.panel, saved.monitor, [], { flash: undefined, secret: saved.webhookSecret }),
        );
      }
      return kit.redirect(`${BASE}/${encodeURIComponent(saved.monitor.id)}`, 'created');
    }),
  );

  const show = async (
    c: Parameters<UiKit['api']>[0],
    panel: Panel,
    id: string,
    extra: Extra,
  ): Promise<Response> => {
    const path = `${API}/${encodeURIComponent(id)}`;
    const monitor = await readOne<ApiMonitor>(kit, c, path, BASE);
    if (monitor instanceof Response) return monitor;
    const runs = await readOne<{ items: ApiRun[] }>(kit, c, `${path}/runs`, BASE);
    if (runs instanceof Response) return runs;
    return htmlResponse(detailPage(panel, monitor, runs.items, extra));
  };

  ui.get(
    '/monitors/:id',
    kit.page('admin', (c, page) => show(c, page.panel, c.req.param('id') ?? '', { flash: page.flash })),
  );

  ui.post(
    '/monitors/:id/enabled',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const here = `${BASE}/${encodeURIComponent(id)}`;
      const result = await kit.api(
        c,
        'PATCH',
        `${API}/${encodeURIComponent(id)}`,
        { enabled: field(form, 'enabled') === 'yes' },
        form,
      );
      return result.status === 200 ? kit.redirect(here, 'saved') : kit.fail(c, result, here);
    }),
  );

  ui.post(
    '/monitors/:id/secret',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const here = `${BASE}/${encodeURIComponent(id)}`;
      if (!confirmed(form)) return kit.redirect(here);
      const result = await kit.api(
        c,
        'POST',
        `${API}/${encodeURIComponent(id)}/webhook-secret`,
        undefined,
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, here);
      return show(c, form.panel, id, { secret: (result.body as { webhookSecret: string }).webhookSecret });
    }),
  );

  ui.post(
    '/monitors/:id/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      if (!confirmed(form)) return kit.redirect(`${BASE}/${encodeURIComponent(id)}`);
      const result = await kit.api(c, 'DELETE', `${API}/${encodeURIComponent(id)}`, undefined, form);
      return result.status === 204 ? kit.redirect(BASE, 'deleted') : kit.fail(c, result, BASE);
    }),
  );
}
