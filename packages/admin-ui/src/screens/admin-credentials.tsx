// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/admin-credentials`: admin key pairs (ADR-0020), owner only. The API key and the private key travel in a
// password field and a textarea to the admin API and are never shown again: the pages show the gateway, the last four
// characters of the API key and the status of the last check. A rejected form is shown again WITHOUT the secrets.
import type { Hono } from 'hono';
import {
  Button,
  Card,
  ConfirmAction,
  Facts,
  Form,
  SelectField,
  TextAreaField,
  TextField,
  Time,
} from '../components.tsx';
import { adminPath, type UiKit } from '../kit.ts';
import {
  type ApiCheck,
  type ApiCredential,
  bodyOf,
  checkFlash,
  confirmed,
  field,
  optional,
  readOne,
  rejected,
  Screen,
  StatusBadge,
} from './shared.tsx';

const BASE = '/admin/admin-credentials';
const CREDENTIALS = '/admin/credentials';

const GATEWAYS = [
  { value: 'production', label: 'Production gateway' },
  { value: 'sandbox', label: 'Sandbox gateway' },
];

const OWNER_ONLY = (
  <p>
    Only an owner can store or change an admin key pair. It can change every data space of its Commerce
    project, so the bridge keeps it sealed and uses it for read-only tools only.
  </p>
);

export function registerAdminCredentials(ui: Hono, kit: UiKit): void {
  const newPage = (
    panel: Parameters<typeof Screen>[0]['panel'],
    extra: {
      errors?: Parameters<typeof Screen>[0]['errors'];
      values?: { name?: string; gateway?: string; probe?: string };
    },
  ) => (
    <Screen title="Add an admin key pair" panel={panel} current={CREDENTIALS} errors={extra.errors}>
      {panel.viewer.role !== 'owner' ? (
        OWNER_ONLY
      ) : (
        <Card id="new-admin-credential" title="Admin key pair">
          <p>
            The Services Connector API key and its RSA private key, as a PKCS#8 PEM. If your key starts with
            the line for an RSA private key, convert it first with{' '}
            <code>openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem</code>. Both are sealed on the
            server and never shown again.
          </p>
          <Form action={BASE} csrf={panel.csrfToken} label="Add an admin key pair">
            <TextField
              name="name"
              label="Name"
              required
              maxlength={32}
              value={extra.values?.name}
              error={extra.errors?.fields['name']}
              hint="Lowercase letters, digits, - or _, starting with a letter."
            />
            <TextField
              name="apiKey"
              label="Admin API key"
              type="password"
              required
              maxlength={512}
              error={extra.errors?.fields['apiKey']}
            />
            <TextAreaField
              name="privateKey"
              label="Private key (PEM)"
              required
              rows={8}
              maxlength={16384}
              autocomplete="off"
              spellcheck={false}
              error={extra.errors?.fields['privateKey']}
              hint="Pasted once, sealed on the server and never shown again."
            />
            <SelectField
              name="gateway"
              label="Gateway"
              value={extra.values?.gateway ?? 'production'}
              options={GATEWAYS}
              error={extra.errors?.fields['gateway']}
              hint="The gateway the key pair was registered with, which is not always the one of the store's environment."
            />
            <TextField
              name="probe"
              label="Check against scope (optional)"
              maxlength={32}
              value={extra.values?.probe}
              error={extra.errors?.fields['probe']}
              hint="The name of an existing scope. The check sends one signed read-only request."
            />
            <Button>Add admin key pair</Button>
          </Form>
        </Card>
      )}
      <p>
        <a href={CREDENTIALS}>Back to credentials</a>
      </p>
    </Screen>
  );

  ui.get(
    '/admin-credentials/new',
    kit.page('admin', (_c, page) => page.html(newPage(page.panel, {}))),
  );

  ui.post(
    '/admin-credentials',
    kit.form('admin', async (c, form) => {
      const name = optional(form, 'name') ?? '';
      const gateway = optional(form, 'gateway') ?? 'production';
      const probe = optional(form, 'probe');
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/admin-credentials',
        {
          name,
          apiKey: field(form, 'apiKey'),
          privateKey: field(form, 'privateKey'),
          gateway,
          ...(probe === undefined ? {} : { probe: { scope: probe } }),
        },
        form,
      );
      if (result.status !== 201) {
        return rejected(kit, c, result, `${BASE}/new`, (errors) =>
          newPage(form.panel, {
            errors,
            values: { name, gateway, ...(probe === undefined ? {} : { probe }) },
          }),
        );
      }
      const check = (result.body as { check?: ApiCheck | null }).check;
      return kit.redirect(CREDENTIALS, checkFlash(check, 'created'));
    }),
  );

  const detail = (
    panel: Parameters<typeof Screen>[0]['panel'],
    row: ApiCredential,
    extra: { flash?: Parameters<typeof Screen>[0]['flash'] },
  ) => {
    const here = `${BASE}/${encodeURIComponent(row.id)}`;
    const owner = panel.viewer.role === 'owner';
    return (
      <Screen title={`Admin key pair ${row.name}`} panel={panel} current={CREDENTIALS} flash={extra.flash}>
        <Card id="facts" title="Status">
          <Facts
            items={[
              ['Name', row.name],
              ['Gateway', row.gateway ?? 'unknown'],
              ['API key', <code>{row.hint}</code>],
              ['Status', <StatusBadge status={row.status} />],
              ['Last check', row.checkedAt === null ? 'never' : <Time at={row.checkedAt} />],
              ['Result code', row.statusCode ?? 'none'],
              ['Updated', <Time at={row.updatedAt} />],
            ]}
          />
        </Card>
        {owner ? (
          <>
            <Card id="check" title="Check the key pair">
              <p>Sends one signed read-only request to the admin API (one upstream request).</p>
              <Form action={`${here}/test`} csrf={panel.csrfToken} label="Check the key pair">
                <TextField
                  name="scope"
                  label="Scope to check against (optional)"
                  maxlength={32}
                  hint="Leave empty to use the first scope this key pair is attached to."
                />
                <Button variant="secondary">Check now</Button>
              </Form>
            </Card>
            <Card id="replace" title="Replace the key pair">
              <Form action={`${here}/key`} csrf={panel.csrfToken} label="Replace the key pair">
                <TextField
                  name="apiKey"
                  label="New admin API key"
                  type="password"
                  required
                  maxlength={512}
                  hint="The old key pair stops being used at once. Asks for a recent sign-in."
                />
                <TextAreaField
                  name="privateKey"
                  label="New private key (PEM, PKCS#8)"
                  required
                  rows={8}
                  maxlength={16384}
                  autocomplete="off"
                  spellcheck={false}
                />
                <SelectField
                  name="gateway"
                  label="Gateway"
                  value={row.gateway ?? 'production'}
                  options={GATEWAYS}
                />
                <TextField
                  name="probe"
                  label="Check against scope (optional)"
                  maxlength={32}
                  hint="The name of an existing scope."
                />
                <Button>Replace key pair</Button>
              </Form>
            </Card>
            <Card id="delete" title="Delete">
              <p>A key pair that a scope still uses cannot be deleted. Detach it from the scope first.</p>
              <ConfirmAction
                action={`${here}/delete`}
                csrf={panel.csrfToken}
                summary="Delete this admin key pair"
                confirm="Delete admin key pair"
              />
            </Card>
          </>
        ) : (
          OWNER_ONLY
        )}
        <p>
          <a href={CREDENTIALS}>Back to credentials</a>
        </p>
      </Screen>
    );
  };

  ui.get(
    '/admin-credentials/:id',
    kit.page('admin', async (c, page) => {
      const row = await readOne<ApiCredential>(
        kit,
        c,
        adminPath`/admin/v1/credentials/${c.req.param('id') ?? ''}`,
        CREDENTIALS,
      );
      if (row instanceof Response) return row;
      if (row.kind !== 'admin-key-pair') return kit.redirect(`${CREDENTIALS}/${encodeURIComponent(row.id)}`);
      return page.html(detail(page.panel, row, { flash: page.flash }));
    }),
  );

  ui.post(
    '/admin-credentials/:id/test',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const scope = optional(form, 'scope');
      const result = await kit.api(
        c,
        'POST',
        adminPath`/admin/v1/admin-credentials/${id}/test`,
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
    '/admin-credentials/:id/key',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      const probe = optional(form, 'probe');
      const gateway = optional(form, 'gateway');
      const result = await kit.api(
        c,
        'PUT',
        adminPath`/admin/v1/admin-credentials/${id}/key`,
        {
          apiKey: field(form, 'apiKey'),
          privateKey: field(form, 'privateKey'),
          ...(gateway === undefined ? {} : { gateway }),
          ...(probe === undefined ? {} : { probe: { scope: probe } }),
        },
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, back);
      return kit.redirect(back, checkFlash((result.body as { check?: ApiCheck | null }).check, 'saved'));
    }),
  );

  ui.post(
    '/admin-credentials/:id/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = `${BASE}/${encodeURIComponent(id)}`;
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/admin-credentials/${id}`,
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(CREDENTIALS, 'deleted');
    }),
  );
}
