// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/tokens`: device tokens of every user. A new token's secret is in the answer to the one POST that created it
// (`no-store`), shown with a copy button, and nowhere else: lists show the prefix only.
import type { Hono } from 'hono';
import {
  Button,
  Card,
  ConfirmAction,
  DataTable,
  Form,
  Pager,
  QueryForm,
  SecretOnce,
  SelectField,
  TextField,
  Time,
} from '../components.tsx';
import { adminPath, type FormErrorSummary, pagerLinks, readCursor, type UiKit } from '../kit.ts';
import { htmlResponse } from '../pages.tsx';
import type { PanelContext } from '../types.ts';
import {
  type ApiToken,
  type ApiUser,
  bodyOf,
  confirmed,
  field,
  readPage,
  readPicker,
  rejected,
  Screen,
  whole,
} from './shared.tsx';

const BASE = '/admin/tokens';

const stateOf = (t: ApiToken, now: number): string =>
  t.revokedAt !== null ? 'revoked' : t.expiresAt <= now ? 'expired' : 'live';

export function registerTokens(ui: Hono, kit: UiKit): void {
  const screen = (
    panel: PanelContext,
    data: { items: readonly ApiToken[]; next: string | null; prev: string | null },
    users: readonly ApiUser[],
    extra: { flash?: Parameters<typeof Screen>[0]['flash']; errors?: FormErrorSummary | null; user?: string },
  ) => {
    const now = kit.deps.now();
    const userOptions = users.map((u) => ({ value: u.id, label: `${u.name} (${u.role})` }));
    return (
      <Screen title="Tokens" panel={panel} current={BASE} flash={extra.flash} errors={extra.errors}>
        <QueryForm action={BASE} label="Filter tokens">
          <SelectField
            name="user"
            label="Show the tokens of"
            value={extra.user ?? ''}
            options={[{ value: '', label: 'Everyone' }, ...userOptions]}
          />
          <Button variant="secondary">Filter</Button>
        </QueryForm>
        <DataTable<ApiToken>
          caption="Device tokens"
          empty="No tokens."
          rows={data.items}
          columns={[
            {
              header: 'User',
              cell: (t) => (
                <a href={`/admin/users/${encodeURIComponent(t.userId)}`}>{t.userName ?? t.userId}</a>
              ),
            },
            { header: 'Name', cell: (t) => t.name },
            { header: 'Prefix', cell: (t) => <code>{t.prefix}</code> },
            { header: 'Scope', cell: (t) => t.scope },
            { header: 'State', cell: (t) => stateOf(t, now) },
            { header: 'Expires', cell: (t) => <Time at={t.expiresAt} /> },
            {
              header: 'Last used',
              cell: (t) => (t.lastUsedAt === null ? 'never' : <Time at={t.lastUsedAt} />),
            },
            {
              header: 'Revoke',
              cell: (t) =>
                t.revokedAt === null ? (
                  <ConfirmAction
                    action={`${BASE}/${encodeURIComponent(t.id)}/revoke`}
                    csrf={panel.csrfToken}
                    summary="Revoke"
                    confirm="Revoke token"
                  >
                    <input type="hidden" name="user" value={extra.user ?? ''} />
                    <p>The device using it stops working at once.</p>
                  </ConfirmAction>
                ) : (
                  '-'
                ),
            },
          ]}
        />
        <Pager label="Tokens pages" {...pagerLinks(BASE, data, { user: extra.user })} />
        <Card id="new-token" title="Create a token">
          <p>
            A token connects an agent (scope mcp) or a script (scope admin, owners and admins only). The
            secret is shown once. Asks for a recent sign-in.
          </p>
          <Form action={BASE} csrf={panel.csrfToken} label="Create a token">
            <SelectField
              name="userId"
              label="For"
              required
              value={extra.user ?? ''}
              options={[{ value: '', label: 'Choose a user' }, ...userOptions]}
              hint={
                users.length >= 200 ? 'The first 200 users, by id. Use the user page for others.' : undefined
              }
            />
            <TextField
              name="name"
              label="Name"
              required
              maxlength={100}
              hint="What it is for, for example Laptop agent."
              error={extra.errors?.fields['name']}
            />
            <SelectField
              name="scope"
              label="Scope"
              value="mcp"
              options={[
                { value: 'mcp', label: 'mcp: agent configurations (reaches /mcp only)' },
                { value: 'admin', label: 'admin: scripts and the CLI (reaches /admin only)' },
              ]}
            />
            <TextField
              name="expiresInDays"
              label="Lifetime in days"
              type="number"
              min={1}
              max={365}
              inputmode="numeric"
              hint="1 to 365. Empty uses the default."
              error={extra.errors?.fields['expiresInDays']}
            />
            <Button>Create token</Button>
          </Form>
        </Card>
      </Screen>
    );
  };

  ui.get(
    '/tokens',
    kit.page('admin', async (c, page) => {
      const wanted = c.req.query('user');
      const user = wanted !== undefined && /^[A-Za-z0-9_.:-]{1,64}$/.test(wanted) ? wanted : undefined;
      const data = await readPage<ApiToken>(
        kit,
        c,
        '/admin/v1/tokens',
        { userId: user, cursor: readCursor(c) },
        '/admin',
      );
      if (data instanceof Response) return data;
      const users = await readPicker<ApiUser>(kit, c, '/admin/v1/users');
      return page.html(
        screen(page.panel, data, users, { flash: page.flash, ...(user === undefined ? {} : { user }) }),
      );
    }),
  );

  ui.post(
    BASE.slice('/admin'.length),
    kit.form('admin', async (c, form) => {
      const userId = field(form, 'userId');
      if (userId === '') return kit.redirect(BASE, 'invalid');
      const days = whole(form, 'expiresInDays');
      const result = await kit.api(
        c,
        'POST',
        adminPath`/admin/v1/users/${userId}/tokens`,
        {
          name: field(form, 'name'),
          scope: field(form, 'scope') === 'admin' ? 'admin' : 'mcp',
          ...(typeof days === 'number' ? { expiresInDays: days } : {}),
        },
        form,
      );
      if (result.status !== 201) {
        const first = await readPage<ApiToken>(kit, c, '/admin/v1/tokens', {}, BASE);
        if (first instanceof Response) return first;
        const users = await readPicker<ApiUser>(kit, c, '/admin/v1/users');
        return rejected(kit, c, result, BASE, (errors) => screen(form.panel, first, users, { errors }));
      }
      const created = bodyOf<{ token: string; name: string; scope: string; expiresAt: number }>(result);
      return htmlResponse(
        <Screen title="Token created" panel={form.panel} current={BASE}>
          <Card id="secret" title="Copy the token now">
            <p>
              It is shown once and cannot be read again. Scope <strong>{created.scope}</strong>, expires{' '}
              <Time at={created.expiresAt} />.
            </p>
            <SecretOnce id="token-value" label="Token" value={created.token} />
          </Card>
          <p>
            <a href={BASE}>Back to tokens</a>
          </p>
        </Screen>,
        201,
      );
    }),
  );

  ui.post(
    `${BASE.slice('/admin'.length)}/:id/revoke`,
    kit.form('admin', async (c, form) => {
      const wanted = field(form, 'user');
      const back = /^[A-Za-z0-9_.:-]{1,64}$/.test(wanted)
        ? `${BASE}?user=${encodeURIComponent(wanted)}`
        : BASE;
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/tokens/${c.req.param('id') ?? ''}`,
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(back, 'revoked');
    }),
  );
}
