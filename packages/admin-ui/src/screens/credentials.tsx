// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/credentials`: storefront keys. A key travels in a password field to the admin API and is never shown again:
// the lists show a hint (the last four characters) and the status of the last check.
import type { Hono } from 'hono';
import {
  Button,
  Card,
  ConfirmAction,
  DataTable,
  Facts,
  Form,
  Pager,
  TextField,
  Time,
} from '../components.tsx';
import { adminPath, type FormErrorSummary, pagerLinks, readCursor, type UiKit } from '../kit.ts';
import {
  type ApiCheck,
  type ApiCredential,
  bodyOf,
  checkFlash,
  confirmed,
  field,
  optional,
  readOne,
  readPage,
  rejected,
  Screen,
  StatusBadge,
} from './shared.tsx';

const BASE = '/admin/credentials';

export function registerCredentials(ui: Hono, kit: UiKit): void {
  const listPage = (
    panel: Parameters<typeof Screen>[0]['panel'],
    page: { items: readonly ApiCredential[]; next: string | null; prev: string | null },
    extra: {
      flash?: Parameters<typeof Screen>[0]['flash'];
      errors?: FormErrorSummary | null;
      values?: { name?: string; probe?: string };
    },
  ) => (
    <Screen title="Credentials" panel={panel} current={BASE} flash={extra.flash} errors={extra.errors}>
      <p>
        A credential holds a storefront key, sealed on the server. The key is never shown again: only its last
        four characters and the result of the last check. An admin key pair (owners only) is the credential of
        the admin read tools.
      </p>
      {panel.viewer.role === 'owner' ? (
        <p>
          <a href="/admin/admin-credentials/new">Add an admin key pair</a>
        </p>
      ) : null}
      <DataTable<ApiCredential>
        caption="Credentials"
        empty="No credentials yet. Add the first one below."
        rows={page.items}
        columns={[
          {
            header: 'Name',
            cell: (r) => (
              <a
                href={`${r.kind === 'admin-key-pair' ? '/admin/admin-credentials' : BASE}/${encodeURIComponent(r.id)}`}
              >
                {r.name}
              </a>
            ),
          },
          {
            header: 'Type',
            cell: (r) =>
              r.kind === 'admin-key-pair' ? `Admin key pair (${r.gateway ?? 'unknown'})` : 'Storefront key',
          },
          { header: 'Key', cell: (r) => <code>{r.hint}</code> },
          { header: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
          {
            header: 'Checked',
            cell: (r) => (r.checkedAt === null ? 'never' : <Time at={r.checkedAt} />),
          },
        ]}
      />
      <Pager label="Credentials pages" {...pagerLinks(BASE, page)} />
      <Card id="new-credential" title="Add a credential">
        <Form action={BASE} csrf={panel.csrfToken} label="Add a credential">
          <TextField
            name="name"
            label="Name"
            required
            maxlength={32}
            value={extra.values?.name}
            error={extra.errors?.fields['name']}
            hint="Lowercase letters, digits, - or _, starting with a letter. Scopes refer to it by this name."
          />
          <TextField
            name="key"
            label="Storefront key"
            type="password"
            required
            maxlength={512}
            error={extra.errors?.fields['key']}
            hint="Pasted once, sealed on the server and never shown again."
          />
          <TextField
            name="probe"
            label="Check against scope (optional)"
            maxlength={32}
            value={extra.values?.probe}
            error={extra.errors?.fields['probe']}
            hint="The name of an existing scope. With it the key is checked as it is saved; without it the check waits until a scope uses the key."
          />
          <Button>Add credential</Button>
        </Form>
      </Card>
    </Screen>
  );

  ui.get(
    '/credentials',
    kit.page('admin', async (c, page) => {
      const data = await readPage<ApiCredential>(
        kit,
        c,
        '/admin/v1/credentials',
        { cursor: readCursor(c) },
        '/admin',
      );
      if (data instanceof Response) return data;
      return page.html(listPage(page.panel, data, { flash: page.flash }));
    }),
  );

  ui.post(
    '/credentials',
    kit.form('admin', async (c, form) => {
      const name = optional(form, 'name') ?? '';
      const probe = optional(form, 'probe');
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/credentials',
        {
          name,
          key: field(form, 'key'),
          ...(probe === undefined ? {} : { probe: { scope: probe } }),
        },
        form,
      );
      if (result.status !== 201) {
        const first = await readPage<ApiCredential>(kit, c, '/admin/v1/credentials', {}, BASE);
        if (first instanceof Response) return first;
        return rejected(kit, c, result, BASE, (errors) =>
          listPage(form.panel, first, {
            errors,
            values: { name, ...(probe === undefined ? {} : { probe }) },
          }),
        );
      }
      const check = (result.body as { check?: ApiCheck | null }).check;
      return kit.redirect(BASE, checkFlash(check, 'created'));
    }),
  );

  const detail = (
    panel: Parameters<typeof Screen>[0]['panel'],
    row: ApiCredential,
    extra: { flash?: Parameters<typeof Screen>[0]['flash'] },
  ) => {
    const here = `${BASE}/${encodeURIComponent(row.id)}`;
    return (
      <Screen title={`Credential ${row.name}`} panel={panel} current={BASE} flash={extra.flash}>
        <Card id="facts" title="Status">
          <Facts
            items={[
              ['Name', row.name],
              ['Key', <code>{row.hint}</code>],
              ['Status', <StatusBadge status={row.status} />],
              ['Last check', row.checkedAt === null ? 'never' : <Time at={row.checkedAt} />],
              ['Result code', row.statusCode ?? 'none'],
              ['Updated', <Time at={row.updatedAt} />],
            ]}
          />
        </Card>
        <Card id="check" title="Check the key">
          <p>Runs one minimal search against Live Search (one upstream request).</p>
          <Form action={`${here}/test`} csrf={panel.csrfToken} label="Check the key">
            <TextField
              name="scope"
              label="Scope to check against (optional)"
              maxlength={32}
              hint="Leave empty to use the first scope that uses this credential."
            />
            <Button variant="secondary">Check now</Button>
          </Form>
        </Card>
        <Card id="replace" title="Replace the key">
          <Form action={`${here}/key`} csrf={panel.csrfToken} label="Replace the key">
            <TextField
              name="key"
              label="New storefront key"
              type="password"
              required
              maxlength={512}
              hint="The old key stops being used at once. Asks for a recent sign-in."
            />
            <TextField
              name="probe"
              label="Check against scope (optional)"
              maxlength={32}
              hint="The name of an existing scope."
            />
            <Button>Replace key</Button>
          </Form>
        </Card>
        <Card id="delete" title="Delete">
          <p>A credential that a scope still uses cannot be deleted. Asks for a recent sign-in.</p>
          <ConfirmAction
            action={`${here}/delete`}
            csrf={panel.csrfToken}
            summary="Delete this credential"
            confirm="Delete credential"
          />
        </Card>
        <p>
          <a href={BASE}>Back to credentials</a>
        </p>
      </Screen>
    );
  };

  ui.get(
    '/credentials/:id',
    kit.page('admin', async (c, page) => {
      const row = await readOne<ApiCredential>(
        kit,
        c,
        adminPath`/admin/v1/credentials/${c.req.param('id') ?? ''}`,
        BASE,
      );
      if (row instanceof Response) return row;
      if (row.kind === 'admin-key-pair')
        return kit.redirect(`/admin/admin-credentials/${encodeURIComponent(row.id)}`);
      return page.html(detail(page.panel, row, { flash: page.flash }));
    }),
  );

  ui.post(
    '/credentials/:id/test',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const scope = optional(form, 'scope');
      const result = await kit.api(
        c,
        'POST',
        adminPath`/admin/v1/credentials/${id}/test`,
        scope === undefined ? undefined : { scope },
        form,
      );
      const back = `${BASE}/${encodeURIComponent(id)}`;
      if (result.status === 400) return kit.redirect(back, 'check_needs_scope');
      if (result.status !== 200) return kit.fail(c, result, back);
      return kit.redirect(back, checkFlash(bodyOf<ApiCheck>(result), 'check_failed'));
    }),
  );

  ui.post(
    '/credentials/:id/key',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      const probe = optional(form, 'probe');
      const result = await kit.api(
        c,
        'PUT',
        adminPath`/admin/v1/credentials/${id}/key`,
        { key: field(form, 'key'), ...(probe === undefined ? {} : { probe: { scope: probe } }) },
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, back);
      return kit.redirect(back, checkFlash((result.body as { check?: ApiCheck | null }).check, 'saved'));
    }),
  );

  ui.post(
    '/credentials/:id/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(c, 'DELETE', adminPath`/admin/v1/credentials/${id}`, undefined, form);
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(BASE, 'deleted');
    }),
  );
}
