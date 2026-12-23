// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/me`, "My access" (every role): the workspaces and effective access of the signed-in person, their device
// tokens (create an `mcp` token, shown once; revoke), their personal scopes with their own keys (ADR-0018) and their
// browser sessions. Everything goes through the admin API's `/me/*` routes as the signed-in person, so a person only
// ever sees and changes their own records.
import type { Context, Hono } from 'hono';
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Badge,
  Button,
  Card,
  CONFIRM_FIELD,
  ConfirmAction,
  DataTable,
  EmptyState,
  Facts,
  Form,
  FormErrors,
  Layout,
  LinkButton,
  SecretOnce,
  SelectField,
  TextField,
  Time,
} from '../components.tsx';
import type { FlashCode } from '../flash.ts';
import { adminPath, type FormErrorSummary, formErrors, type UiKit, type VerifiedForm } from '../kit.ts';
import { htmlResponse } from '../pages.tsx';
import type { ApiResult, PanelContext } from '../types.ts';

const ME = '/admin/me';

interface MyGrant {
  workspace: string;
  mode: 'stored' | 'pass-through';
  available: boolean;
  groups: string[];
  tools: string[];
  callBudget: number | null;
  dailyQuota: number | null;
  scopes: string[];
  defaultScope: string | null;
  memberScopes: boolean;
  personalScopes: string[];
  skippedPersonal: string[];
}
interface MyUsage {
  workspaces: {
    workspace: string;
    dailyQuota: number | null;
    workspaceDailyQuota: number | null;
    usedToday: number;
  }[];
  items: { workspace: string; day: string; calls: number; upstreamRequests: number }[];
}
interface MyToken {
  id: string;
  name: string;
  scope: string;
  prefix: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}
interface MyScope {
  id: string;
  name: string;
  config: Record<string, unknown>;
  hint: string;
  status: 'unknown' | 'ok' | 'failed';
  statusCode: string | null;
  checkedAt: number | null;
}
interface MySession {
  id: string;
  provider: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  current: boolean;
}

const itemsOf = <T,>(result: ApiResult): T[] | null => {
  if (result.status !== 200) return null;
  const items = (result.body as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as T[]) : null;
};

/** The fields of the scope form, read from a submitted form or from a stored configuration. */
interface ScopeFormValues {
  name: string;
  api: string;
  environment: string;
  environmentId: string;
  websiteCode: string;
  storeCode: string;
  storeViewCode: string;
  customerGroup: string;
}
const SCOPE_FIELDS = [
  'api',
  'environment',
  'environmentId',
  'websiteCode',
  'storeCode',
  'storeViewCode',
  'customerGroup',
] as const;
const EMPTY_SCOPE: ScopeFormValues = {
  name: '',
  api: 'search',
  environment: 'production',
  environmentId: '',
  websiteCode: '',
  storeCode: '',
  storeViewCode: '',
  customerGroup: '',
};
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const valuesFromConfig = (name: string, config: Record<string, unknown>): ScopeFormValues => ({
  name,
  api: text(config['api']) || 'search',
  environment: text(config['environment']) || 'production',
  environmentId: text(config['environmentId']),
  websiteCode: text(config['websiteCode']),
  storeCode: text(config['storeCode']),
  storeViewCode: text(config['storeViewCode']),
  customerGroup: text(config['customerGroup']),
});
const valuesFromForm = (form: VerifiedForm): ScopeFormValues =>
  ({
    name: (form.fields.get('name') ?? '').trim(),
    ...Object.fromEntries(SCOPE_FIELDS.map((f) => [f, (form.fields.get(f) ?? '').trim()])),
  }) as ScopeFormValues;
/** The API body's `config`: blank fields are left out so the API's defaults apply. */
const configFrom = (v: ScopeFormValues): Record<string, string> => {
  const config: Record<string, string> = {};
  for (const f of SCOPE_FIELDS) if (v[f] !== '') config[f] = v[f];
  return config;
};

const STATUS_TONE = { ok: 'ok', failed: 'error', unknown: 'muted' } as const;
/** After a change: plain "Saved", or "saved, checked later" when the check had to wait (the API returns `check: null`). */
const savedFlash = (result: { readonly body: unknown }): FlashCode => {
  const body = result.body as { check?: unknown; status?: unknown } | null;
  return body?.check === null && body.status === 'unknown' ? 'saved_check_later' : 'saved';
};

const STATUS_WORD = { ok: 'works', failed: 'failed', unknown: 'not checked' } as const;

function ScopeFields(props: {
  values: ScopeFormValues;
  errors: FormErrorSummary | null;
  withName: boolean;
}): JSX.Element {
  const { values: v, errors } = props;
  return (
    <>
      {props.withName ? (
        <TextField
          name="name"
          label="Name"
          value={v.name}
          required
          maxlength={32}
          hint="Lowercase letters, digits, - or _, starting with a letter. Used as the scope argument of the tools."
          error={errors?.fields['name']}
          spellcheck={false}
        />
      ) : null}
      <SelectField
        name="api"
        label="API"
        value={v.api}
        options={[
          { value: 'search', label: 'Live Search' },
          { value: 'catalog-service', label: 'Catalog Service' },
        ]}
        error={errors?.fields['api']}
      />
      <SelectField
        name="environment"
        label="Environment"
        value={v.environment}
        options={[
          { value: 'production', label: 'Production' },
          { value: 'sandbox', label: 'Sandbox' },
        ]}
        error={errors?.fields['environment']}
      />
      <TextField
        name="environmentId"
        label="Environment id"
        value={v.environmentId}
        required
        maxlength={64}
        error={errors?.fields['environmentId']}
        spellcheck={false}
      />
      <TextField
        name="websiteCode"
        label="Website code"
        value={v.websiteCode}
        maxlength={64}
        hint="Blank: base"
        spellcheck={false}
        error={errors?.fields['websiteCode']}
      />
      <TextField
        name="storeCode"
        label="Store code"
        value={v.storeCode}
        maxlength={64}
        hint="Blank: main_website_store"
        spellcheck={false}
        error={errors?.fields['storeCode']}
      />
      <TextField
        name="storeViewCode"
        label="Store view code"
        value={v.storeViewCode}
        maxlength={64}
        hint="Blank: default"
        spellcheck={false}
        error={errors?.fields['storeViewCode']}
      />
      <TextField
        name="customerGroup"
        label="Customer group"
        value={v.customerGroup}
        maxlength={40}
        hint="Blank: 0"
        spellcheck={false}
        error={errors?.fields['customerGroup']}
      />
    </>
  );
}

interface MeData {
  grants: MyGrant[] | null;
  tokens: MyToken[] | null;
  scopes: MyScope[] | null;
  sessions: MySession[] | null;
  usage: MyUsage | null;
}

async function load(kit: UiKit, c: Context): Promise<MeData> {
  const [grants, tokens, scopes, sessions, usage] = await Promise.all([
    kit.api(c, 'GET', '/admin/v1/me/grants'),
    kit.api(c, 'GET', '/admin/v1/me/tokens'),
    kit.api(c, 'GET', '/admin/v1/me/scopes'),
    kit.api(c, 'GET', '/admin/v1/me/sessions?limit=50'),
    kit.api(c, 'GET', '/admin/v1/me/usage'),
  ]);
  return {
    grants: itemsOf<MyGrant>(grants),
    tokens: itemsOf<MyToken>(tokens),
    scopes: itemsOf<MyScope>(scopes),
    sessions: itemsOf<MySession>(sessions),
    usage: usage.status === 200 ? (usage.body as MyUsage) : null,
  };
}

const list = (names: readonly string[]): string => (names.length === 0 ? 'none' : names.join(', '));
const unavailable = (what: string) => (
  <p class="muted">{`${what} could not be loaded. Try again in a moment.`}</p>
);

export function registerMe(ui: Hono, kit: UiKit): void {
  const csrfOf = (panel: PanelContext): string => panel.csrfToken;

  function view(
    panel: PanelContext,
    data: MeData,
    extra: {
      flash?: Parameters<typeof Layout>[0]['flash'];
      scopeForm?: { values: ScopeFormValues; errors: FormErrorSummary | null };
    } = {},
  ) {
    const csrf = csrfOf(panel);
    const grants = data.grants ?? [];
    const allows = grants.some((g) => g.memberScopes);
    const scopes = data.scopes ?? [];
    const form = extra.scopeForm ?? { values: EMPTY_SCOPE, errors: null };
    return (
      <Layout title="My access" panel={panel} current={ME} flash={extra.flash ?? null}>
        <Card id="workspaces" title="My workspaces">
          {data.grants === null ? (
            unavailable('Your workspaces')
          ) : (
            <DataTable
              caption="Workspaces you can use and what you are offered in each"
              empty="You have no access to any workspace yet. Ask an administrator."
              rows={grants}
              columns={[
                {
                  header: 'Workspace',
                  cell: (g) => (
                    <>
                      <code>{g.workspace}</code>
                      {g.available ? null : <Badge tone="muted">not available</Badge>}
                    </>
                  ),
                },
                { header: 'Mode', cell: (g) => g.mode },
                { header: 'Tool groups', cell: (g) => list(g.groups) },
                { header: 'Tools', cell: (g) => `${g.tools.length}` },
                {
                  header: 'Calls per request',
                  cell: (g) => (g.callBudget === null ? 'n/a' : `${g.callBudget}`),
                },
                { header: 'Daily limit', cell: (g) => (g.dailyQuota === null ? 'none' : `${g.dailyQuota}`) },
                {
                  header: 'Scopes',
                  cell: (g) =>
                    g.mode === 'pass-through'
                      ? 'your own key, sent with each request'
                      : `${list(g.scopes)}${g.defaultScope === null ? '' : ` (default ${g.defaultScope})`}`,
                },
                {
                  header: 'My personal scopes',
                  cell: (g) =>
                    g.memberScopes ? (
                      <>
                        {list(g.personalScopes)}
                        {g.skippedPersonal.length === 0
                          ? null
                          : ` (not offered, a workspace scope has the same name: ${g.skippedPersonal.join(', ')})`}
                      </>
                    ) : (
                      'not allowed here'
                    ),
                },
              ]}
            />
          )}
          <p>
            <LinkButton href="/admin/connect" variant="secondary">
              Connect a tool
            </LinkButton>
          </p>
        </Card>

        <Card id="usage" title="My usage">
          {data.usage === null ? (
            unavailable('Your usage')
          ) : (
            <>
              <DataTable
                caption="Your upstream requests today (UTC) against your quota"
                empty="You have no access to any workspace yet."
                rows={data.usage.workspaces}
                columns={[
                  { header: 'Workspace', cell: (w) => <code>{w.workspace}</code> },
                  { header: 'Used today', cell: (w) => String(w.usedToday) },
                  {
                    header: 'My daily quota',
                    cell: (w) => (w.dailyQuota === null ? 'none' : `${w.dailyQuota}`),
                  },
                  {
                    header: 'Workspace quota',
                    cell: (w) => (w.workspaceDailyQuota === null ? 'none' : `${w.workspaceDailyQuota}`),
                  },
                ]}
              />
              <details class="row-detail">
                <summary>My last 30 days</summary>
                <DataTable
                  caption="Your calls and upstream requests per day"
                  empty="No calls in the last 30 days."
                  rows={[...data.usage.items].reverse()}
                  columns={[
                    { header: 'Day', cell: (u) => u.day },
                    { header: 'Workspace', cell: (u) => u.workspace },
                    { header: 'Calls', cell: (u) => String(u.calls) },
                    { header: 'Upstream requests', cell: (u) => String(u.upstreamRequests) },
                  ]}
                />
              </details>
            </>
          )}
        </Card>

        <Card id="tokens" title="My devices and tokens">
          <p>
            A device token lets one of your tools use your access through <code>/mcp</code>. It works only
            there, and only with what you are allowed above.
          </p>
          {data.tokens === null ? (
            unavailable('Your tokens')
          ) : (
            <DataTable
              caption="Your device tokens"
              empty="You have no device tokens."
              rows={data.tokens}
              columns={[
                { header: 'Name', cell: (t) => t.name },
                { header: 'Starts with', cell: (t) => <code>{t.prefix}</code> },
                { header: 'Scope', cell: (t) => t.scope },
                { header: 'Expires', cell: (t) => <Time at={t.expiresAt} /> },
                {
                  header: 'Last used',
                  cell: (t) => (t.lastUsedAt === null ? 'never' : <Time at={t.lastUsedAt} />),
                },
                {
                  header: 'Status',
                  cell: (t) =>
                    t.revokedAt !== null ? (
                      <Badge tone="muted">revoked</Badge>
                    ) : t.expiresAt <= kit.deps.now() ? (
                      <Badge tone="muted">expired</Badge>
                    ) : (
                      <Badge tone="ok">live</Badge>
                    ),
                },
                {
                  header: 'Actions',
                  cell: (t) =>
                    t.revokedAt === null ? (
                      <Form
                        action={`${ME}/tokens/${encodeURIComponent(t.id)}/revoke`}
                        csrf={csrf}
                        label={`Revoke ${t.name}`}
                      >
                        <Button variant="danger">Revoke</Button>
                      </Form>
                    ) : null,
                },
              ]}
            />
          )}
          <h3>Create a token</h3>
          <Form action={`${ME}/tokens`} csrf={csrf} label="Create a device token">
            <TextField
              name="name"
              id="token-name"
              label="Name"
              required
              maxlength={100}
              hint="For example: laptop, work PC."
            />
            <TextField
              name="days"
              label="Days it stays valid"
              type="number"
              min={1}
              max={365}
              value={90}
              inputmode="numeric"
            />
            <Button>Create token</Button>
          </Form>
          <p class="muted">
            Creating a token needs a recent sign-in. The token is shown once, right after you create it.
          </p>
        </Card>

        <Card id="scopes" title="My personal scopes">
          <p>
            A personal scope points at a storefront with <strong>your own key</strong>. Only you can use it,
            and only in workspaces whose administrators allow it. The key is stored encrypted: nobody can read
            it back, not even an owner. A workspace scope with the same name always wins.
          </p>
          {data.scopes === null ? (
            unavailable('Your personal scopes')
          ) : (
            <DataTable
              caption="Your personal scopes"
              empty="You have no personal scopes."
              rows={scopes}
              columns={[
                { header: 'Name', cell: (s) => <code>{s.name}</code> },
                { header: 'API', cell: (s) => text(s.config['api']) },
                { header: 'Environment id', cell: (s) => <code>{text(s.config['environmentId'])}</code> },
                { header: 'Key', cell: (s) => <code>{s.hint}</code> },
                {
                  header: 'Status',
                  cell: (s) => <Badge tone={STATUS_TONE[s.status]}>{STATUS_WORD[s.status]}</Badge>,
                },
                {
                  header: 'Actions',
                  cell: (s) => (
                    <LinkButton href={`${ME}/scopes/${encodeURIComponent(s.id)}`} variant="secondary">
                      Edit
                    </LinkButton>
                  ),
                },
              ]}
            />
          )}
          {allows ? (
            <>
              <h3>Add a personal scope</h3>
              <Form action={`${ME}/scopes`} csrf={csrf} label="Add a personal scope">
                <FormErrors message={form.errors?.message} />
                <ScopeFields values={form.values} errors={form.errors} withName />
                <TextField
                  name="key"
                  label="Storefront API key"
                  type="password"
                  required
                  maxlength={512}
                  hint="Stored encrypted and checked once with a single search. It is never shown again."
                />
                <Button>Add and check</Button>
              </Form>
            </>
          ) : (
            <EmptyState message="None of your workspaces allows personal scopes. Ask an administrator if you need one." />
          )}
        </Card>

        <Card id="sessions" title="My sessions">
          {data.sessions === null ? (
            unavailable('Your sessions')
          ) : (
            <DataTable
              caption="Browsers you are signed in on"
              empty="No sessions."
              rows={data.sessions}
              columns={[
                { header: 'Signed in with', cell: (s) => s.provider },
                { header: 'Since', cell: (s) => <Time at={s.createdAt} /> },
                { header: 'Last seen', cell: (s) => <Time at={s.lastSeenAt} /> },
                { header: 'Expires', cell: (s) => <Time at={s.expiresAt} /> },
                {
                  header: 'Actions',
                  cell: (s) =>
                    s.current ? (
                      <Badge tone="info">this browser</Badge>
                    ) : (
                      <Form
                        action={`${ME}/sessions/${encodeURIComponent(s.id)}/revoke`}
                        csrf={csrf}
                        label="End session"
                      >
                        <Button variant="danger">End</Button>
                      </Form>
                    ),
                },
              ]}
            />
          )}
        </Card>
      </Layout>
    );
  }

  const scopePath = (id: string): string => `${ME}/scopes/${encodeURIComponent(id)}`;

  function scopePage(
    panel: PanelContext,
    s: MyScope,
    extra: {
      flash?: Parameters<typeof Layout>[0]['flash'];
      values?: ScopeFormValues;
      errors?: FormErrorSummary | null;
    } = {},
  ) {
    const csrf = csrfOf(panel);
    const values = extra.values ?? valuesFromConfig(s.name, s.config);
    return (
      <Layout title={`Personal scope ${s.name}`} panel={panel} current={ME} flash={extra.flash ?? null}>
        <Card id="state" title="State">
          <Facts
            items={[
              ['Name', <code>{s.name}</code>],
              ['Key', <code>{s.hint}</code>],
              ['Status', <Badge tone={STATUS_TONE[s.status]}>{STATUS_WORD[s.status]}</Badge>],
              ['Last check', s.checkedAt === null ? 'never' : <Time at={s.checkedAt} />],
              ['Check result', s.statusCode ?? 'none'],
            ]}
          />
          <Form action={`${scopePath(s.id)}/check`} csrf={csrf} label="Check the key now">
            <Button variant="secondary">Check now</Button>
          </Form>
          <p class="muted">A check is one search with your key. It can run once every 10 seconds.</p>
        </Card>
        <Card id="config" title="Configuration">
          <Form action={scopePath(s.id)} csrf={csrf} label="Change the configuration">
            <FormErrors message={extra.errors?.message} />
            <ScopeFields values={values} errors={extra.errors ?? null} withName={false} />
            <Button>Save and check</Button>
          </Form>
        </Card>
        <Card id="key" title="Replace the key">
          <Form action={`${scopePath(s.id)}/key`} csrf={csrf} label="Replace the key">
            <TextField name="key" label="New storefront API key" type="password" required maxlength={512} />
            <Button>Replace and check</Button>
          </Form>
          <p class="muted">Replacing the key needs a recent sign-in.</p>
        </Card>
        <Card id="delete" title="Delete">
          <ConfirmAction
            action={`${scopePath(s.id)}/delete`}
            csrf={csrf}
            summary="Delete this personal scope"
            confirm="Delete scope"
          >
            <p>The scope and its stored key are removed at once.</p>
          </ConfirmAction>
        </Card>
        <p>
          <a href={ME}>Back to My access</a>
        </p>
      </Layout>
    );
  }

  const findScope = async (c: Context, id: string): Promise<MyScope | undefined> =>
    itemsOf<MyScope>(await kit.api(c, 'GET', '/admin/v1/me/scopes'))?.find((x) => x.id === id);

  ui.get(
    '/me',
    kit.page('member', async (c, page) =>
      page.html(view(page.panel, await load(kit, c), { flash: page.flash })),
    ),
  );

  ui.get(
    '/me/scopes/:id',
    kit.page('member', async (c, page) => {
      const found = await findScope(c, c.req.param('id') ?? '');
      if (found === undefined) return kit.redirect(ME, 'not_found');
      return page.html(scopePage(page.panel, found, { flash: page.flash }));
    }),
  );

  // ---- tokens
  ui.post(
    '/me/tokens',
    kit.form('member', async (c, form) => {
      const days = Number.parseInt(form.fields.get('days') ?? '', 10);
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/me/tokens',
        {
          name: (form.fields.get('name') ?? '').trim(),
          ...(Number.isInteger(days) ? { expiresInDays: days } : {}),
        },
        form,
      );
      const token = (result.body as { token?: unknown } | null)?.token;
      if (result.status !== 201 || typeof token !== 'string') return kit.fail(c, result, ME);
      // The one time the token is shown: rendered in this response, never in a URL, a redirect or a flash.
      return htmlResponse(
        <Layout title="Token created" panel={form.panel} current={ME}>
          <Card id="new-token" title="Your new device token">
            <p>
              <strong>Copy it now.</strong> It is shown only on this page and cannot be read again. If you
              lose it, revoke it and create another.
            </p>
            <SecretOnce id="device-token" label="Device token" value={token} />
            <p>
              <LinkButton href="/admin/connect">Go to Connect to use it in a tool</LinkButton>{' '}
              <LinkButton href={ME} variant="secondary">
                Back to My access
              </LinkButton>
            </p>
          </Card>
        </Layout>,
      );
    }),
  );
  ui.post(
    '/me/tokens/:id/revoke',
    kit.form('member', async (c, form) => {
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/me/tokens/${c.req.param('id') ?? ''}`,
        undefined,
        form,
      );
      return result.status === 204 ? kit.redirect(ME, 'revoked') : kit.fail(c, result, ME);
    }),
  );
  ui.post(
    '/me/sessions/:id/revoke',
    kit.form('member', async (c, form) => {
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/me/sessions/${c.req.param('id') ?? ''}`,
        undefined,
        form,
      );
      return result.status === 204 ? kit.redirect(ME, 'revoked') : kit.fail(c, result, ME);
    }),
  );

  // ---- personal scopes
  ui.post(
    '/me/scopes',
    kit.form('member', async (c, form) => {
      const values = valuesFromForm(form);
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/me/scopes',
        { name: values.name, config: configFrom(values), key: (form.fields.get('key') ?? '').trim() },
        form,
      );
      if (result.status === 201) return kit.redirect(ME, 'created');
      const errors = result.status === 400 ? formErrors(result.body) : null;
      if (errors === null) return kit.fail(c, result, ME);
      // The key is never put back into the page: only the non-secret fields are.
      return htmlResponse(view(form.panel, await load(kit, c), { scopeForm: { values, errors } }), 400);
    }),
  );
  ui.post(
    '/me/scopes/:id',
    kit.form('member', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const values = valuesFromForm(form);
      const result = await kit.api(
        c,
        'PATCH',
        adminPath`/admin/v1/me/scopes/${id}`,
        { config: configFrom(values) },
        form,
      );
      if (result.status === 200) return kit.redirect(scopePath(id), savedFlash(result));
      const errors = result.status === 400 ? formErrors(result.body) : null;
      const found = errors === null ? undefined : await findScope(c, id);
      if (errors === null || found === undefined) return kit.fail(c, result, scopePath(id));
      return htmlResponse(scopePage(form.panel, found, { values, errors }), 400);
    }),
  );
  ui.post(
    '/me/scopes/:id/key',
    kit.form('member', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const result = await kit.api(
        c,
        'PUT',
        adminPath`/admin/v1/me/scopes/${id}/key`,
        { key: (form.fields.get('key') ?? '').trim() },
        form,
      );
      return result.status === 200
        ? kit.redirect(scopePath(id), savedFlash(result))
        : kit.fail(c, result, scopePath(id));
    }),
  );
  ui.post(
    '/me/scopes/:id/check',
    kit.form('member', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const result = await kit.api(c, 'POST', adminPath`/admin/v1/me/scopes/${id}/test`, undefined, form);
      if (result.status === 409) return kit.redirect(scopePath(id), 'check_too_soon');
      return result.status === 200
        ? kit.redirect(scopePath(id), 'checked')
        : kit.fail(c, result, scopePath(id));
    }),
  );
  ui.post(
    '/me/scopes/:id/delete',
    kit.form('member', async (c, form) => {
      const id = c.req.param('id') ?? '';
      if (form.fields.get(CONFIRM_FIELD) !== 'yes') return kit.redirect(scopePath(id));
      const result = await kit.api(c, 'DELETE', adminPath`/admin/v1/me/scopes/${id}`, undefined, form);
      return result.status === 204 ? kit.redirect(ME, 'deleted') : kit.fail(c, result, scopePath(id));
    }),
  );
}
