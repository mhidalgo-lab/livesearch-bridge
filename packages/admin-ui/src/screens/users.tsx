// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/users`: people, their roles, sessions, sign-in identities and setup codes. The owner boundary (only owners
// create, change, disable or delete owners and admins) is decided by the admin API; the screens only hide what the API
// would refuse.
import type { Hono } from 'hono';
import {
  Button,
  Card,
  ConfirmAction,
  DataTable,
  Facts,
  Form,
  LinkButton,
  Pager,
  SecretOnce,
  SelectField,
  TextField,
  Time,
} from '../components.tsx';
import { adminPath, type FormErrorSummary, pagerLinks, readCursor, type UiKit } from '../kit.ts';
import { htmlResponse } from '../pages.tsx';
import type { PanelContext } from '../types.ts';
import {
  type ApiGrant,
  type ApiIdentity,
  type ApiSession,
  type ApiUser,
  bodyOf,
  confirmed,
  field,
  optional,
  RoleBadge,
  readOne,
  readPage,
  rejected,
  Screen,
  whole,
} from './shared.tsx';

const BASE = '/admin/users';
const userHref = (id: string): string => `${BASE}/${encodeURIComponent(id)}`;
/** Where a session or identity action returns: the person's page, or the list when the form did not say whose. */
const backOf = (user: string | undefined): string => (user === undefined ? BASE : userHref(user));

const roleOptions = (viewer: PanelContext['viewer']): { value: string; label: string }[] =>
  viewer.role === 'owner'
    ? [
        { value: 'member', label: 'member: uses workspaces they were given' },
        { value: 'admin', label: 'admin: manages the server, not owners' },
        { value: 'owner', label: 'owner: manages everything, including owners' },
      ]
    : [{ value: 'member', label: 'member: uses workspaces they were given' }];

/** Whether the viewer may change this person (the API decides again). */
const mayManage = (viewer: PanelContext['viewer'], target: ApiUser): boolean =>
  viewer.role === 'owner' || target.role === 'member';

export function registerUsers(ui: Hono, kit: UiKit): void {
  // ---- list and create
  const listScreen = (
    panel: PanelContext,
    data: { items: readonly ApiUser[]; next: string | null; prev: string | null },
    extra: {
      flash?: Parameters<typeof Screen>[0]['flash'];
      errors?: FormErrorSummary | null;
      values?: Record<string, string>;
    },
  ) => (
    <Screen title="Users" panel={panel} current={BASE} flash={extra.flash} errors={extra.errors}>
      <DataTable<ApiUser>
        caption="Users"
        empty="No users."
        rows={data.items}
        columns={[
          { header: 'Name', cell: (u) => <a href={userHref(u.id)}>{u.name}</a> },
          { header: 'Email', cell: (u) => u.email ?? 'not set' },
          { header: 'Role', cell: (u) => <RoleBadge role={u.role} /> },
          { header: 'Status', cell: (u) => (u.disabled ? 'disabled' : 'enabled') },
          { header: 'Created', cell: (u) => <Time at={u.createdAt} /> },
        ]}
      />
      <Pager label="Users pages" {...pagerLinks(BASE, data)} />
      <Card id="new-user" title="Add a user">
        <p>
          The person signs in with their identity provider. Their email must match, or an owner gives them a
          setup code (owners and admins).
        </p>
        <Form action={BASE} csrf={panel.csrfToken} label="Add a user">
          <TextField
            name="name"
            label="Name"
            required
            maxlength={100}
            value={extra.values?.['name']}
            error={extra.errors?.fields['name']}
          />
          <TextField
            name="email"
            label="Email"
            type="email"
            maxlength={254}
            value={extra.values?.['email']}
            error={extra.errors?.fields['email']}
            hint="Optional. Used to match the sign-in; stored in lower case."
          />
          <SelectField
            name="role"
            label="Role"
            value={extra.values?.['role'] ?? 'member'}
            options={roleOptions(panel.viewer)}
            hint={
              panel.viewer.role === 'owner'
                ? 'Creating an owner or admin asks for a recent sign-in.'
                : 'Only an owner can add owners and admins.'
            }
          />
          <Button>Add user</Button>
        </Form>
      </Card>
    </Screen>
  );

  ui.get(
    '/users',
    kit.page('admin', async (c, page) => {
      const data = await readPage<ApiUser>(kit, c, '/admin/v1/users', { cursor: readCursor(c) }, '/admin');
      if (data instanceof Response) return data;
      return page.html(listScreen(page.panel, data, { flash: page.flash }));
    }),
  );

  ui.post(
    '/users',
    kit.form('admin', async (c, form) => {
      const name = field(form, 'name');
      const email = optional(form, 'email');
      const role = optional(form, 'role') ?? 'member';
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/users',
        { name, role, ...(email === undefined ? {} : { email }) },
        form,
      );
      if (result.status !== 201) {
        const first = await readPage<ApiUser>(kit, c, '/admin/v1/users', {}, BASE);
        if (first instanceof Response) return first;
        return rejected(kit, c, result, BASE, (errors) =>
          listScreen(form.panel, first, {
            errors,
            values: { name, role, ...(email === undefined ? {} : { email }) },
          }),
        );
      }
      return kit.redirect(userHref(bodyOf<ApiUser>(result).id), 'created');
    }),
  );

  // ---- one user
  ui.get(
    '/users/:id',
    kit.page('admin', async (c, page) => {
      const { panel } = page;
      const id = c.req.param('id') ?? '';
      const user = await readOne<ApiUser>(kit, c, adminPath`/admin/v1/users/${id}`, BASE);
      if (user instanceof Response) return user;
      const here = userHref(user.id);
      const manage = mayManage(panel.viewer, user);
      const own = user.id === panel.viewer.id;
      const gcursor = readCursor(c, 'gcursor');
      const scursor = readCursor(c, 'scursor');
      const grants = await readPage<ApiGrant>(
        kit,
        c,
        '/admin/v1/grants',
        { userId: user.id, cursor: gcursor },
        BASE,
      );
      if (grants instanceof Response) return grants;
      // Sessions and identities are the person's own business: owners see all, admins those of members and themselves.
      const sessions = manage
        ? await readPage<ApiSession>(
            kit,
            c,
            adminPath`/admin/v1/users/${user.id}/sessions`,
            { cursor: scursor },
            here,
          )
        : null;
      if (sessions instanceof Response) return sessions;
      const identities = manage
        ? await kit.api(c, 'GET', adminPath`/admin/v1/users/${user.id}/identities`)
        : null;
      const identityRows: readonly ApiIdentity[] =
        identities !== null && identities.status === 200
          ? ((identities.body as { items?: ApiIdentity[] }).items ?? [])
          : [];
      return page.html(
        <Screen title={`User ${user.name}`} panel={panel} current={BASE} flash={page.flash}>
          <Card id="facts" title="Overview">
            <Facts
              items={[
                ['Name', user.name],
                ['Email', user.email ?? 'not set'],
                ['Role', <RoleBadge role={user.role} />],
                ['Status', user.disabled ? 'disabled' : 'enabled'],
                ['Created', <Time at={user.createdAt} />],
              ]}
            />
            {manage ? null : <p class="muted">Only an owner can change owners and admins.</p>}
          </Card>
          {manage ? (
            <Card id="edit" title="Edit">
              <Form action={here} csrf={panel.csrfToken} label="Edit the user">
                <TextField name="name" label="Name" required maxlength={100} value={user.name} />
                <TextField
                  name="email"
                  label="Email"
                  type="email"
                  maxlength={254}
                  value={user.email ?? undefined}
                  hint="Empty removes it."
                />
                {panel.viewer.role === 'owner' && !own ? (
                  <SelectField
                    name="role"
                    label="Role"
                    value={user.role}
                    options={roleOptions(panel.viewer)}
                    hint="Changing a role asks for a recent sign-in. The last enabled owner cannot be demoted."
                  />
                ) : null}
                <Button>Save</Button>
              </Form>
            </Card>
          ) : null}
          {manage && !own ? (
            <Card id="state" title="Access">
              {user.disabled ? (
                <Form action={`${here}/enable`} csrf={panel.csrfToken} label="Enable the user">
                  <Button variant="secondary">Enable user</Button>
                </Form>
              ) : (
                <ConfirmAction
                  action={`${here}/disable`}
                  csrf={panel.csrfToken}
                  summary="Disable this user"
                  confirm="Disable user"
                >
                  <p>
                    Disabling ends their sessions and revokes their admin tokens. Asks for a recent sign-in.
                  </p>
                </ConfirmAction>
              )}
              <ConfirmAction
                action={`${here}/delete`}
                csrf={panel.csrfToken}
                summary="Delete this user"
                confirm="Delete user"
              >
                <p>
                  Deleting removes their tokens, grants, identities and sessions. The last owner cannot be
                  deleted. Asks for a recent sign-in.
                </p>
              </ConfirmAction>
            </Card>
          ) : null}
          {panel.viewer.role === 'owner' && user.role !== 'member' && !user.disabled ? (
            <Card id="setup-code" title="Setup code">
              <p>
                A one-time code that binds a sign-in identity to this owner or admin. Shown once; they type it
                at the setup page, so it never travels in a link.
              </p>
              <Form action={`${here}/setup-code`} csrf={panel.csrfToken} label="Create a setup code">
                <TextField
                  name="minutes"
                  label="Lifetime in minutes"
                  type="number"
                  min={5}
                  max={120}
                  value={30}
                  inputmode="numeric"
                />
                <Button variant="secondary">Create setup code</Button>
              </Form>
            </Card>
          ) : null}
          <Card id="grants" title="Workspaces">
            <DataTable<ApiGrant>
              caption="Workspaces of this user"
              empty="No access to any workspace."
              rows={grants.items}
              columns={[
                {
                  header: 'Workspace',
                  cell: (g) => (
                    <a href={`/admin/grants/${encodeURIComponent(g.id)}`}>
                      {g.workspaceName ?? g.workspaceId}
                    </a>
                  ),
                },
              ]}
            />
            <Pager
              label="Workspaces pages"
              {...pagerLinks(here, grants, { scursor: scursor ?? undefined }, 'gcursor')}
            />
          </Card>
          {manage ? (
            <Card id="tokens" title="Device tokens">
              <p>
                <LinkButton href={`/admin/tokens?user=${encodeURIComponent(user.id)}`} variant="secondary">
                  Tokens of this user
                </LinkButton>
              </p>
              <ConfirmAction
                action={`${here}/revoke-tokens`}
                csrf={panel.csrfToken}
                summary="Revoke every live token"
                confirm="Revoke all tokens"
              >
                <p>Every device of this user stops working at once.</p>
              </ConfirmAction>
            </Card>
          ) : null}
          {sessions === null ? null : (
            <Card id="sessions" title="Sessions">
              <DataTable<ApiSession>
                caption="Live sessions"
                empty="No live sessions."
                rows={sessions.items}
                columns={[
                  { header: 'Provider', cell: (s) => s.provider },
                  { header: 'Signed in', cell: (s) => <Time at={s.createdAt} /> },
                  { header: 'Last seen', cell: (s) => <Time at={s.lastSeenAt} /> },
                  { header: 'Expires', cell: (s) => <Time at={s.expiresAt} /> },
                  {
                    header: 'End',
                    cell: (s) =>
                      s.current ? (
                        'this session'
                      ) : (
                        <Form
                          action={`/admin/sessions/${encodeURIComponent(s.id)}/revoke`}
                          csrf={panel.csrfToken}
                          label="End the session"
                        >
                          <input type="hidden" name="user" value={user.id} />
                          <Button variant="danger">End session</Button>
                        </Form>
                      ),
                  },
                ]}
              />
              <Pager
                label="Sessions pages"
                {...pagerLinks(here, sessions, { gcursor: gcursor ?? undefined }, 'scursor')}
              />
            </Card>
          )}
          {sessions === null ? null : (
            <Card id="identities" title="Sign-in identities">
              <DataTable<ApiIdentity>
                caption="Identities"
                empty="No sign-in identity is bound yet."
                rows={identityRows}
                columns={[
                  { header: 'Provider', cell: (i) => i.provider },
                  { header: 'Bound', cell: (i) => <Time at={i.createdAt} /> },
                  {
                    header: 'Unbind',
                    cell: (i) => (
                      <ConfirmAction
                        action={`/admin/identities/${encodeURIComponent(i.id)}/delete`}
                        csrf={panel.csrfToken}
                        summary="Unbind"
                        confirm="Unbind identity"
                      >
                        <input type="hidden" name="user" value={user.id} />
                        <p>
                          They can sign in with this provider again only through a matching email or a setup
                          code. Asks for a recent sign-in.
                        </p>
                      </ConfirmAction>
                    ),
                  },
                ]}
              />
            </Card>
          )}
          <p>
            <a href={BASE}>Back to users</a>
          </p>
        </Screen>,
      );
    }),
  );

  ui.post(
    '/users/:id',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const here = userHref(id);
      const current = await readOne<ApiUser>(kit, c, adminPath`/admin/v1/users/${id}`, BASE);
      if (current instanceof Response) return current;
      const email = optional(form, 'email');
      const role = optional(form, 'role');
      const body: Record<string, unknown> = {
        name: field(form, 'name'),
        email: email ?? null,
        // A role is sent only when it changes: a change of role asks for a recent sign-in, a rename does not.
        ...(role === undefined || role === current.role ? {} : { role }),
      };
      const result = await kit.api(c, 'PATCH', adminPath`/admin/v1/users/${id}`, body, form);
      if (result.status !== 200) return kit.fail(c, result, here);
      return kit.redirect(here, 'saved');
    }),
  );

  for (const [action, disabled, flash] of [
    ['disable', true, 'disabled'],
    ['enable', false, 'enabled'],
  ] as const) {
    ui.post(
      `/users/:id/${action}`,
      kit.form('admin', async (c, form) => {
        const id = c.req.param('id') ?? '';
        const here = userHref(id);
        if (disabled && !confirmed(form)) return kit.redirect(here);
        const result = await kit.api(c, 'PATCH', adminPath`/admin/v1/users/${id}`, { disabled }, form);
        if (result.status !== 200) return kit.fail(c, result, here);
        return kit.redirect(here, flash);
      }),
    );
  }

  ui.post(
    '/users/:id/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const here = userHref(id);
      if (!confirmed(form)) return kit.redirect(here);
      const result = await kit.api(c, 'DELETE', adminPath`/admin/v1/users/${id}`, undefined, form);
      if (result.status !== 204) return kit.fail(c, result, here);
      return kit.redirect(BASE, 'deleted');
    }),
  );

  ui.post(
    '/users/:id/revoke-tokens',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const here = userHref(id);
      if (!confirmed(form)) return kit.redirect(here);
      const result = await kit.api(
        c,
        'POST',
        adminPath`/admin/v1/users/${id}/tokens/revoke-all`,
        undefined,
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, here);
      return kit.redirect(here, 'revoked');
    }),
  );

  // The code is shown in the answer to this one POST and nowhere else: a reload shows the user page without it.
  ui.post(
    '/users/:id/setup-code',
    kit.form('owner', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const here = userHref(id);
      const minutes = whole(form, 'minutes');
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/setup-codes',
        { userId: id, ...(typeof minutes === 'number' ? { minutes } : {}) },
        form,
      );
      if (result.status !== 201) return kit.fail(c, result, here);
      const created = bodyOf<{ code: string; expiresAt: number }>(result);
      return htmlResponse(
        <Screen title="Setup code" panel={form.panel} current={BASE}>
          <Card id="code" title="Copy the code now">
            <p>
              It is shown once and cannot be read again. It works once and expires at{' '}
              <Time at={created.expiresAt} />.
            </p>
            <SecretOnce id="setup-code-value" label="Setup code" value={created.code} />
            <p>
              The person opens the setup page of this server, signs in with their provider and types the code.
            </p>
          </Card>
          <p>
            <a href={here}>Back to the user</a>
          </p>
        </Screen>,
        201,
      );
    }),
  );

  ui.post(
    '/sessions/:id/revoke',
    kit.form('admin', async (c, form) => {
      const back = backOf(optional(form, 'user'));
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/sessions/${c.req.param('id') ?? ''}`,
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(back, 'revoked');
    }),
  );

  ui.post(
    '/identities/:id/delete',
    kit.form('admin', async (c, form) => {
      const back = backOf(optional(form, 'user'));
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/identities/${c.req.param('id') ?? ''}`,
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(back, 'deleted');
    }),
  );
}
