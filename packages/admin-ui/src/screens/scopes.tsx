// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/scopes`: data spaces of Live Search (API kind, environment, store codes, customer group). The form is
// specific to the API kind chosen in a first step, explains each code and sends one configuration to the admin API,
// which validates it with the same rules as the YAML configuration. "Test scope" runs the whoami probe.
import type { Context, Hono } from 'hono';
import {
  Button,
  Card,
  Checkbox,
  ConfirmAction,
  DataTable,
  Facts,
  Form,
  LinkButton,
  Pager,
  SelectField,
  TextAreaField,
  TextField,
  Time,
} from '../components.tsx';
import {
  adminPath,
  type FormErrorSummary,
  pagerLinks,
  readCursor,
  type UiKit,
  type VerifiedForm,
} from '../kit.ts';
import { htmlResponse } from '../pages.tsx';
import type { PanelContext } from '../types.ts';
import {
  type ApiCheck,
  type ApiCredential,
  type ApiScope,
  bodyOf,
  checkFlash,
  confirmed,
  field,
  optional,
  pairs,
  readOne,
  readPage,
  readPicker,
  rejected,
  Screen,
} from './shared.tsx';

const BASE = '/admin/scopes';
type ApiKind = 'search' | 'catalog-service' | 'optimizer';
const KINDS: Readonly<Record<ApiKind, { label: string; text: string }>> = {
  search: {
    label: 'Live Search (search)',
    text: 'Product search and facets of a Live Search data space. Needs a storefront key.',
  },
  'catalog-service': {
    label: 'Catalog Service',
    text: 'Product and category data of a Catalog Service data space. Needs a storefront key.',
  },
  optimizer: {
    label: 'Commerce Optimizer',
    text: 'A Commerce Optimizer tenant and catalog view. Uses no key.',
  },
};
const isKind = (v: string | undefined): v is ApiKind =>
  v === 'search' || v === 'catalog-service' || v === 'optimizer';

type Values = Readonly<Record<string, string>>;

const linesOf = (record: unknown): string =>
  record !== null && typeof record === 'object'
    ? Object.entries(record as Record<string, unknown>)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join('\n')
    : '';

/** The form values of a stored configuration. */
function valuesOf(row: ApiScope): Values {
  const c = row.config;
  const sf = (c['storefront'] ?? {}) as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
  return {
    credentialId: row.credentialId ?? '',
    environment: text(c['environment']),
    environmentId: text(c['environmentId']),
    websiteCode: text(c['websiteCode']),
    storeCode: text(c['storeCode']),
    storeViewCode: text(c['storeViewCode']),
    customerGroup: text(c['customerGroup']),
    customerGroupNames: linesOf(c['customerGroupNames']),
    adminUrl: text(c['adminUrl']),
    region: text(c['region']),
    tenantId: text(c['tenantId']),
    viewId: text(c['viewId']),
    priceBookId: text(c['priceBookId']),
    policies: linesOf(c['policies']),
    storefrontUrl: text(sf['url']),
    productPath: text(sf['productPath']),
    searchPath: text(sf['searchPath']),
    categoryPath: text(sf['categoryPath']),
  };
}

const valuesOfForm = (form: VerifiedForm): Values =>
  Object.fromEntries([...form.fields.entries()].filter(([k]) => k !== 'key'));

/** The configuration a form describes, or a message when part of it is not of the expected shape. */
function configOf(
  form: VerifiedForm,
  api: ApiKind,
): { config: Record<string, unknown> } | { problem: string } {
  const storefrontUrl = optional(form, 'storefrontUrl');
  const storefront =
    storefrontUrl === undefined
      ? {}
      : {
          storefront: {
            url: storefrontUrl,
            ...(optional(form, 'productPath') === undefined
              ? {}
              : { productPath: optional(form, 'productPath') }),
            ...(optional(form, 'searchPath') === undefined
              ? {}
              : { searchPath: optional(form, 'searchPath') }),
            ...(optional(form, 'categoryPath') === undefined
              ? {}
              : { categoryPath: optional(form, 'categoryPath') }),
          },
        };
  const environment = optional(form, 'environment') ?? 'production';
  if (api === 'optimizer') {
    const policies = pairs(form, 'policies');
    if (policies === null) return { problem: 'Policies must be lines of the form Name=Value.' };
    return {
      config: {
        api,
        environment,
        ...(optional(form, 'region') === undefined ? {} : { region: optional(form, 'region') }),
        tenantId: field(form, 'tenantId'),
        viewId: field(form, 'viewId'),
        ...(optional(form, 'priceBookId') === undefined
          ? {}
          : { priceBookId: optional(form, 'priceBookId') }),
        ...(policies === undefined ? {} : { policies }),
        ...storefront,
      },
    };
  }
  const groupNames = pairs(form, 'customerGroupNames');
  if (groupNames === null) return { problem: 'Customer group names must be lines of the form 0=Guest.' };
  const given = (name: string): Record<string, string> => {
    const v = optional(form, name);
    return v === undefined ? {} : { [name]: v };
  };
  return {
    config: {
      api,
      environment,
      environmentId: field(form, 'environmentId'),
      ...given('websiteCode'),
      ...given('storeCode'),
      ...given('storeViewCode'),
      ...given('customerGroup'),
      ...(groupNames === undefined ? {} : { customerGroupNames: groupNames }),
      ...given('adminUrl'),
      ...storefront,
    },
  };
}

function ScopeFields(props: {
  readonly api: ApiKind;
  readonly values: Values;
  readonly errors: FormErrorSummary | null | undefined;
  readonly credentials: readonly ApiCredential[];
}): ReturnType<typeof Card> {
  const v = (n: string): string | undefined => (props.values[n] === '' ? undefined : props.values[n]);
  const e = (n: string): string | undefined => props.errors?.fields[n];
  return (
    <>
      <SelectField
        name="environment"
        label="Environment"
        value={props.values['environment'] || 'production'}
        options={[
          { value: 'production', label: 'production' },
          { value: 'sandbox', label: 'sandbox' },
        ]}
        hint="Sandbox and production are separate Live Search environments with their own data spaces."
      />
      {props.api === 'optimizer' ? (
        <>
          <TextField
            name="region"
            label="Region"
            value={v('region')}
            error={e('region')}
            maxlength={16}
            hint="The Commerce Optimizer region of the tenant. Default na1."
          />
          <TextField
            name="tenantId"
            label="Tenant id"
            required
            value={v('tenantId')}
            error={e('tenantId')}
            maxlength={64}
            hint="Letters, digits and hyphens, not starting or ending with a hyphen."
          />
          <TextField
            name="viewId"
            label="Catalog view id"
            required
            value={v('viewId')}
            error={e('viewId')}
            maxlength={128}
            hint="The catalog view this scope reads."
          />
          <TextField
            name="priceBookId"
            label="Price book id (optional)"
            value={v('priceBookId')}
            error={e('priceBookId')}
            maxlength={128}
          />
          <TextAreaField
            name="policies"
            label="Policies (optional)"
            rows={3}
            value={props.values['policies']}
            error={e('policies')}
            hint="One Name=Value per line, for example Brand=Acme. At most 10."
            spellcheck={false}
          />
        </>
      ) : (
        <>
          <SelectField
            name="credentialId"
            label="Credential"
            required
            value={props.values['credentialId'] ?? ''}
            error={e('credentialId')}
            options={[
              { value: '', label: 'Choose a credential' },
              ...props.credentials
                .filter((c) => c.kind === 'storefront-key')
                .map((c) => ({ value: c.id, label: `${c.name} (${c.hint})` })),
            ]}
            hint={
              props.credentials.length >= 200
                ? 'The first 200 credentials, by name.'
                : 'The storefront key this scope uses. Add keys under Credentials.'
            }
          />
          <TextField
            name="environmentId"
            label="Environment id"
            required
            value={v('environmentId')}
            error={e('environmentId')}
            maxlength={64}
            spellcheck={false}
            hint="The Commerce environment id (8 to 64 letters, digits or dashes)."
          />
          <TextField
            name="websiteCode"
            label="Website code"
            value={v('websiteCode')}
            error={e('websiteCode')}
            maxlength={64}
            hint="Code of the website. Empty means base."
          />
          <TextField
            name="storeCode"
            label="Store code"
            value={v('storeCode')}
            error={e('storeCode')}
            maxlength={64}
            hint="Code of the store (the group of store views). Empty means main_website_store."
          />
          <TextField
            name="storeViewCode"
            label="Store view code"
            value={v('storeViewCode')}
            error={e('storeViewCode')}
            maxlength={64}
            hint="Code of the store view whose language and catalog are read. Empty means default."
          />
          <TextField
            name="customerGroup"
            label="Customer group"
            value={v('customerGroup')}
            error={e('customerGroup')}
            maxlength={40}
            spellcheck={false}
            hint="A numeric group id (0 is the not-logged-in group) or a 40-character lowercase hex value. Empty means 0. Prices and visibility depend on it."
          />
          <TextAreaField
            name="customerGroupNames"
            label="Customer group names (optional)"
            rows={3}
            value={props.values['customerGroupNames']}
            error={e('customerGroupNames')}
            hint="One id=Name per line, for example 0=Guest. Names help people read results; they change nothing upstream."
            spellcheck={false}
          />
          <TextField
            name="adminUrl"
            label="Commerce admin URL (optional)"
            type="url"
            value={v('adminUrl')}
            error={e('adminUrl')}
            maxlength={200}
            hint="The https address of the Commerce admin, for example https://shop.example.test/admin. The admin tools use it to add links to their results; it is never fetched."
          />
        </>
      )}
      <TextField
        name="storefrontUrl"
        label="Storefront URL (optional)"
        type="url"
        value={v('storefrontUrl')}
        error={e('storefrontUrl')}
        maxlength={200}
        hint="The public https address of the shop, for example https://shop.example.test/. It is used to build product links; it is never fetched."
      />
      <TextField
        name="productPath"
        label="Product path (optional)"
        value={v('productPath')}
        maxlength={200}
        hint="Path template of a product page, from the storefront."
      />
      <TextField name="searchPath" label="Search path (optional)" value={v('searchPath')} maxlength={200} />
      <TextField
        name="categoryPath"
        label="Category path (optional)"
        value={v('categoryPath')}
        maxlength={200}
      />
    </>
  ) as never;
}

/** The admin key pair of a scope (ADR-0020): everyone sees its gateway, hint and status; only an owner changes it. */
function AdminCredentialCard(props: {
  readonly panel: PanelContext;
  readonly row: ApiScope;
  readonly credentials: readonly ApiCredential[];
}) {
  const { panel, row, credentials } = props;
  const here = `${BASE}/${encodeURIComponent(row.id)}/admin-credential`;
  const current = credentials.find((c) => c.id === row.adminCredentialId);
  return (
    <Card id="admin-credential" title="Admin credential">
      <p>
        Lets the admin read tools (synonyms, merchandising rules, facet configuration, search analytics) work
        on this scope when its workspace enables the admin group. It is separate from the storefront key.
      </p>
      <Facts
        items={[
          [
            'Attached',
            row.adminCredentialId === null
              ? 'none'
              : current === undefined
                ? 'an admin key pair'
                : `${current.name} (${current.gateway ?? 'unknown'} gateway, key ${current.hint}, ${current.status})`,
          ],
        ]}
      />
      {row.adminCredentialId === null ? null : (
        <Facts items={[['Writes', row.adminWrites === true ? 'allowed' : 'not allowed']]} />
      )}
      {panel.viewer.role !== 'owner' ? (
        <p>Only an owner can attach or detach an admin key pair, or allow writes.</p>
      ) : (
        <>
          {credentials.length === 0 ? (
            <p>
              No admin key pair is stored yet. <a href="/admin/admin-credentials/new">Add one</a> first.
            </p>
          ) : (
            <Form action={here} csrf={panel.csrfToken} label="Attach an admin key pair">
              <SelectField
                name="adminCredentialId"
                label="Admin key pair"
                required
                value={row.adminCredentialId ?? ''}
                options={[
                  { value: '', label: 'Choose an admin key pair' },
                  ...credentials.map((c) => ({
                    value: c.id,
                    label: `${c.name} (${c.gateway ?? 'unknown'}, ${c.hint})`,
                  })),
                ]}
              />
              <Button>Attach</Button>
            </Form>
          )}
          {row.adminCredentialId === null ? null : (
            <Form
              action={`${BASE}/${encodeURIComponent(row.id)}/writes`}
              csrf={panel.csrfToken}
              label="Writes"
            >
              <Checkbox
                name="adminWrites"
                label="Allow writes"
                checked={row.adminWrites === true}
                hint="Lets approved changes to synonyms and merchandising rules be sent to this scope's data space. A workspace also needs a write policy and the writes group."
              />
              <Button>Save writes setting</Button>
            </Form>
          )}
          {row.adminCredentialId === null ? null : (
            <ConfirmAction
              action={`${here}/delete`}
              csrf={panel.csrfToken}
              summary="Detach the admin key pair"
              confirm="Detach admin key pair"
            />
          )}
        </>
      )}
    </Card>
  );
}

export function registerScopes(ui: Hono, kit: UiKit): void {
  const credentialsOf = (c: Context): Promise<readonly ApiCredential[]> =>
    kit.api(c, 'GET', '/admin/v1/credentials?limit=200').then((r) => {
      const items = (r.body as { items?: unknown } | null)?.items;
      return r.status === 200 && Array.isArray(items) ? (items as ApiCredential[]) : [];
    });

  // ---- list
  ui.get(
    '/scopes',
    kit.page('admin', async (c, page) => {
      const data = await readPage<ApiScope>(kit, c, '/admin/v1/scopes', { cursor: readCursor(c) }, '/admin');
      if (data instanceof Response) return data;
      const credentials = await readPicker<ApiCredential>(kit, c, '/admin/v1/credentials');
      const nameOf = new Map(credentials.map((x) => [x.id, x.name]));
      const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
      return page.html(
        <Screen title="Scopes" panel={page.panel} current={BASE} flash={page.flash}>
          <p>
            A scope is one data space of Live Search: the API kind, the environment and the codes that decide
            which products a workspace sees.
          </p>
          <p>
            <LinkButton href={`${BASE}/new`}>New scope</LinkButton>
          </p>
          <DataTable<ApiScope>
            caption="Scopes"
            empty="No scopes yet."
            rows={data.items}
            columns={[
              { header: 'Name', cell: (r) => <a href={`${BASE}/${encodeURIComponent(r.id)}`}>{r.name}</a> },
              { header: 'API', cell: (r) => text(r.config['api']) },
              { header: 'Environment', cell: (r) => text(r.config['environment']) },
              {
                header: 'Environment or tenant id',
                cell: (r) => <code>{text(r.config['environmentId'] ?? r.config['tenantId'])}</code>,
              },
              {
                header: 'Credential',
                cell: (r) => (r.credentialId === null ? 'none' : (nameOf.get(r.credentialId) ?? 'unknown')),
              },
              { header: 'Updated', cell: (r) => <Time at={r.updatedAt} /> },
            ]}
          />
          <Pager label="Scopes pages" {...pagerLinks(BASE, data)} />
        </Screen>,
      );
    }),
  );

  // ---- create
  const newForm = (
    panel: PanelContext,
    api: ApiKind,
    values: Values,
    credentials: readonly ApiCredential[],
    errors?: FormErrorSummary | null,
  ) => (
    <Screen title={`New scope: ${KINDS[api].label}`} panel={panel} current={BASE} errors={errors}>
      <Form action={BASE} csrf={panel.csrfToken} label="New scope">
        <input type="hidden" name="api" value={api} />
        <TextField
          name="name"
          label="Name"
          required
          value={values['name']}
          error={errors?.fields['name']}
          maxlength={32}
          hint="Lowercase letters, digits, - or _, starting with a letter. Workspaces and tools refer to the scope by this name. It cannot change later."
        />
        <ScopeFields api={api} values={values} errors={errors} credentials={credentials} />
        <Button>Create scope</Button>
      </Form>
      <p>
        <a href={`${BASE}/new`}>Choose another API kind</a>
      </p>
    </Screen>
  );

  ui.get(
    '/scopes/new',
    kit.page('admin', async (c, page) => {
      const api = c.req.query('api');
      if (!isKind(api)) {
        return page.html(
          <Screen title="New scope" panel={page.panel} current={BASE} flash={page.flash}>
            <p>Which API does this scope talk to?</p>
            <div class="cards">
              {(Object.keys(KINDS) as ApiKind[]).map((k) => (
                <Card id={`kind-${k}`} title={KINDS[k].label}>
                  <p>{KINDS[k].text}</p>
                  <p>
                    <LinkButton href={`${BASE}/new?api=${k}`} variant="secondary">
                      Use this
                    </LinkButton>
                  </p>
                </Card>
              ))}
            </div>
          </Screen>,
        );
      }
      return page.html(newForm(page.panel, api, {}, api === 'optimizer' ? [] : await credentialsOf(c)));
    }),
  );

  ui.post(
    '/scopes',
    kit.form('admin', async (c, form) => {
      const api = optional(form, 'api');
      if (!isKind(api)) return kit.redirect(`${BASE}/new`, 'invalid');
      const values = valuesOfForm(form);
      const built = configOf(form, api);
      const credentials = api === 'optimizer' ? [] : await credentialsOf(c);
      if ('problem' in built) {
        return htmlResponse(
          newForm(form.panel, api, values, credentials, { message: built.problem, fields: {} }),
          400,
        );
      }
      const credentialId = optional(form, 'credentialId');
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/scopes',
        {
          name: field(form, 'name'),
          config: built.config,
          ...(credentialId === undefined || api === 'optimizer' ? {} : { credentialId }),
        },
        form,
      );
      if (result.status !== 201) {
        return rejected(kit, c, result, `${BASE}/new?api=${api}`, (errors) =>
          newForm(form.panel, api, values, credentials, errors),
        );
      }
      const check = (result.body as { check?: ApiCheck | null }).check;
      return kit.redirect(BASE, checkFlash(check, 'created'));
    }),
  );

  // ---- one scope
  const detail = (
    panel: PanelContext,
    row: ApiScope,
    values: Values,
    credentials: readonly ApiCredential[],
    extra: {
      flash?: Parameters<typeof Screen>[0]['flash'];
      errors?: FormErrorSummary | null;
      credential?: ApiCredential | undefined;
    },
  ) => {
    const here = `${BASE}/${encodeURIComponent(row.id)}`;
    const api = isKind(String(row.config['api'])) ? (String(row.config['api']) as ApiKind) : 'search';
    return (
      <Screen
        title={`Scope ${row.name}`}
        panel={panel}
        current={BASE}
        flash={extra.flash}
        errors={extra.errors}
      >
        <Card id="facts" title="Overview">
          <Facts
            items={[
              ['Name', row.name],
              ['API', KINDS[api].label],
              [
                'Credential',
                row.credentialId === null
                  ? 'none'
                  : (credentials.find((c) => c.id === row.credentialId)?.name ?? 'unknown'),
              ],
              ['Updated', <Time at={row.updatedAt} />],
            ]}
          />
        </Card>
        {api === 'optimizer' ? null : (
          <AdminCredentialCard
            panel={panel}
            row={row}
            credentials={credentials.filter((c) => c.kind === 'admin-key-pair')}
          />
        )}
        <Card id="test" title="Test scope">
          <p>
            Runs the whoami probe: one minimal search with this scope and its key (one upstream request). It
            tells whether Live Search accepts the key for this environment and whether the scope sees
            products.
          </p>
          <Form action={`${here}/test`} csrf={panel.csrfToken} label="Test scope">
            <Button variant="secondary">Test scope</Button>
          </Form>
        </Card>
        <Card id="edit" title="Settings">
          <Form action={here} csrf={panel.csrfToken} label="Scope settings">
            <ScopeFields api={api} values={values} errors={extra.errors} credentials={credentials} />
            <Button>Save</Button>
          </Form>
        </Card>
        <Card id="delete" title="Delete">
          <p>Workspaces that use this scope lose it, and a default scope that names it is cleared.</p>
          <ConfirmAction
            action={`${here}/delete`}
            csrf={panel.csrfToken}
            summary="Delete this scope"
            confirm="Delete scope"
          />
        </Card>
        <p>
          <a href={BASE}>Back to scopes</a>
        </p>
      </Screen>
    );
  };

  ui.get(
    '/scopes/:id',
    kit.page('admin', async (c, page) => {
      const row = await readOne<ApiScope>(
        kit,
        c,
        adminPath`/admin/v1/scopes/${c.req.param('id') ?? ''}`,
        BASE,
      );
      if (row instanceof Response) return row;
      const credentials = row.config['api'] === 'optimizer' ? [] : await credentialsOf(c);
      return page.html(detail(page.panel, row, valuesOf(row), credentials, { flash: page.flash }));
    }),
  );

  ui.post(
    '/scopes/:id',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      const row = await readOne<ApiScope>(kit, c, adminPath`/admin/v1/scopes/${id}`, BASE);
      if (row instanceof Response) return row;
      const api = String(row.config['api']);
      if (!isKind(api)) return kit.redirect(back, 'invalid');
      const values = valuesOfForm(form);
      const credentials = api === 'optimizer' ? [] : await credentialsOf(c);
      const built = configOf(form, api);
      if ('problem' in built) {
        return htmlResponse(
          detail(form.panel, row, values, credentials, { errors: { message: built.problem, fields: {} } }),
          400,
        );
      }
      const body: Record<string, unknown> = { config: built.config };
      if (api !== 'optimizer') body['credentialId'] = optional(form, 'credentialId') ?? null;
      const result = await kit.api(c, 'PATCH', adminPath`/admin/v1/scopes/${id}`, body, form);
      if (result.status !== 200) {
        return rejected(kit, c, result, back, (errors) =>
          detail(form.panel, row, values, credentials, { errors }),
        );
      }
      return kit.redirect(back, checkFlash((result.body as { check?: ApiCheck | null }).check, 'saved'));
    }),
  );

  ui.post(
    '/scopes/:id/test',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      const result = await kit.api(c, 'POST', adminPath`/admin/v1/scopes/${id}/test`, undefined, form);
      if (result.status === 400) return kit.redirect(back, 'check_needs_scope');
      if (result.status === 409) return kit.redirect(back, 'check_too_soon');
      if (result.status !== 200) return kit.fail(c, result, back);
      return kit.redirect(back, checkFlash(bodyOf<ApiCheck>(result), 'check_failed'));
    }),
  );

  ui.post(
    '/scopes/:id/admin-credential',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      const result = await kit.api(
        c,
        'PUT',
        adminPath`/admin/v1/scopes/${id}/admin-credential`,
        { credentialId: field(form, 'adminCredentialId') },
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, back);
      return kit.redirect(back, 'saved');
    }),
  );

  ui.post(
    '/scopes/:id/writes',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      const result = await kit.api(
        c,
        'PATCH',
        adminPath`/admin/v1/scopes/${id}`,
        { adminWrites: form.fields.has('adminWrites') },
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, back);
      return kit.redirect(back, 'saved');
    }),
  );

  ui.post(
    '/scopes/:id/admin-credential/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/scopes/${id}/admin-credential`,
        undefined,
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, back);
      return kit.redirect(back, 'saved');
    }),
  );

  ui.post(
    '/scopes/:id/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(c, 'DELETE', adminPath`/admin/v1/scopes/${id}`, undefined, form);
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(BASE, 'deleted');
    }),
  );
}
