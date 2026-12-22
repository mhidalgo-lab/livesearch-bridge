// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/oauth` (owners and admins): OAuth for MCP clients (ADR-0019, P6-07). The configuration (read-only), the
// owner's switch for dynamic client registration, every connected app with a way to disconnect it, and the OAuth
// clients with a way to delete one. Client names and redirect URIs are what clients said about themselves: untrusted
// text, rendered escaped. Refusals of the anonymous endpoints are in the audit log under `oauth.*`.
import type { Hono } from 'hono';
import {
  Badge,
  Button,
  Card,
  ConfirmAction,
  DataTable,
  Facts,
  Form,
  Pager,
  QueryForm,
  SelectField,
  Time,
} from '../components.tsx';
import { adminPath, pagerLinks, readCursor, type UiKit } from '../kit.ts';
import {
  type ApiConnection,
  type ApiOAuthClient,
  type ApiOAuthSettings,
  type ApiUser,
  clientLabel,
  confirmed,
  field,
  RoleBadge,
  readOne,
  readPage,
  readPicker,
  Screen,
  withQuery,
} from './shared.tsx';

const BASE = '/admin/oauth';
const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** The audit viewer with every OAuth action (refusals of the anonymous endpoints included). */
export const OAUTH_AUDIT_HREF = '/admin/audit?tool=oauth.*';

const REASONS: Readonly<Record<string, string>> = Object.freeze({
  replaced: 'replaced by a new consent',
  user: 'disconnected by the user',
  admin: 'disconnected by an administrator',
  client: 'revoked by the app',
  'code-reuse': 'code used twice',
  'refresh-reuse': 'refresh token reused',
  'user-disabled': 'user disabled',
  'privileged-grant': 'ended when the person was given admin or writes',
});

const stateOf = (r: ApiConnection, now: number) =>
  r.revokedAt !== null ? (
    <Badge tone="muted">{`ended: ${REASONS[r.revokedReason ?? ''] ?? 'revoked'}`}</Badge>
  ) : r.expiresAt <= now ? (
    <Badge tone="muted">expired</Badge>
  ) : (
    <Badge tone="ok">live</Badge>
  );

export function registerOAuth(ui: Hono, kit: UiKit): void {
  ui.get(
    '/oauth',
    kit.page('admin', async (c, page) => {
      const { panel } = page;
      const wanted = c.req.query('user');
      const user = wanted !== undefined && ID.test(wanted) ? wanted : undefined;
      const state = c.req.query('state') === 'all' ? 'all' : undefined;
      const settings = await readOne<ApiOAuthSettings>(kit, c, '/admin/v1/oauth/settings', '/admin');
      if (settings instanceof Response) return settings;
      const connections = await readPage<ApiConnection>(
        kit,
        c,
        '/admin/v1/connections',
        { userId: user, state, cursor: readCursor(c, 'ccursor') },
        '/admin',
      );
      if (connections instanceof Response) return connections;
      const clients = await readPage<ApiOAuthClient>(
        kit,
        c,
        '/admin/v1/oauth/clients',
        { cursor: readCursor(c, 'kcursor') },
        '/admin',
      );
      if (clients instanceof Response) return clients;
      const users = await readPicker<ApiUser>(kit, c, '/admin/v1/users');
      const now = kit.deps.now();
      const owner = panel.viewer.role === 'owner';
      const hosts =
        settings.metadataHosts === 'any'
          ? 'any host (*)'
          : settings.metadataHosts.length === 0
            ? 'none: client metadata documents are off'
            : settings.metadataHosts.join(', ');
      return page.html(
        <Screen title="OAuth" panel={panel} current={BASE} flash={page.flash}>
          <Card id="settings" title="Settings">
            <Facts
              items={[
                ['OAuth (LB_OAUTH)', settings.enabled ? 'on' : 'off'],
                ['Client metadata hosts', hosts],
                ['Dynamic registration', settings.dcr ? 'open' : 'closed'],
                ['Registered apps awaiting approval', String(settings.pendingClients)],
              ]}
            />
            <p>
              The first two are set in the server configuration. Dynamic registration lets any app register
              itself at /oauth/register; leave it closed unless an app you use needs it. A registered app
              cannot be connected until an owner approves it below: approve only an app you recognise, whose
              redirect address you expect.
            </p>
            {owner ? (
              <Form action={`${BASE}/settings`} csrf={panel.csrfToken} label="Dynamic registration">
                <input type="hidden" name="dcr" value={settings.dcr ? 'off' : 'on'} />
                <p class="hint">Asks for a recent sign-in.</p>
                <Button variant={settings.dcr ? 'danger' : 'secondary'}>
                  {settings.dcr ? 'Close dynamic registration' : 'Open dynamic registration'}
                </Button>
              </Form>
            ) : (
              <p class="hint">Only an owner opens or closes dynamic registration.</p>
            )}
            <p>
              Refused registrations, token requests and consents are in the{' '}
              <a href={OAUTH_AUDIT_HREF}>audit log under oauth.*</a>.
            </p>
          </Card>

          <h2>Connected apps</h2>
          <QueryForm action={BASE} label="Filter connected apps">
            <SelectField
              name="user"
              label="Show the apps of"
              value={user ?? ''}
              options={[
                { value: '', label: 'Everyone' },
                ...users.map((u) => ({ value: u.id, label: `${u.name} (${u.role})` })),
              ]}
            />
            <SelectField
              name="state"
              label="Which"
              value={state ?? 'live'}
              options={[
                { value: 'live', label: 'Live only' },
                { value: 'all', label: 'Live, ended and expired' },
              ]}
            />
            <Button variant="secondary">Filter</Button>
          </QueryForm>
          <DataTable<ApiConnection>
            caption="Connected apps"
            empty="No connected apps."
            rows={connections.items}
            columns={[
              {
                header: 'User',
                cell: (r) => (
                  <span>
                    <a href={`/admin/users/${encodeURIComponent(r.userId)}`}>{r.userName}</a>{' '}
                    <RoleBadge role={r.userRole} />
                  </span>
                ),
              },
              { header: 'App', cell: (r) => clientLabel(r.clientName, r.clientId, r.clientKind) },
              { header: 'Workspace', cell: (r) => r.workspaceName },
              { header: 'Connected', cell: (r) => <Time at={r.createdAt} /> },
              {
                header: 'Last used',
                cell: (r) => (r.lastUsedAt === null ? 'never' : <Time at={r.lastUsedAt} />),
              },
              { header: 'State', cell: (r) => stateOf(r, now) },
              {
                header: 'Disconnect',
                cell: (r) =>
                  r.revokedAt === null && r.expiresAt > now ? (
                    <ConfirmAction
                      action={`${BASE}/connections/${encodeURIComponent(r.id)}/revoke`}
                      csrf={panel.csrfToken}
                      summary="Disconnect"
                      confirm="Disconnect app"
                    >
                      <input type="hidden" name="user" value={user ?? ''} />
                      <p>The app stops working at once; its user has to allow it again.</p>
                    </ConfirmAction>
                  ) : (
                    '-'
                  ),
              },
            ]}
          />
          <Pager
            label="Connected apps pages"
            {...pagerLinks(BASE, connections, { user, state }, 'ccursor')}
          />

          <h2>Clients</h2>
          <p>
            A client with a metadata document is recorded when someone first allows it; a registered client
            when it registers. A registered client's name is its own claim: approve it only if you know which
            app it is and where it redirects. Deleting a client disconnects every app made through it, for
            everyone.
          </p>
          <DataTable<ApiOAuthClient>
            caption="OAuth clients"
            empty="No clients yet."
            rows={clients.items}
            columns={[
              {
                header: 'App',
                cell: (k) => (
                  <span>
                    {clientLabel(k.name, k.id, k.kind)}{' '}
                    {k.pending ? <Badge tone="error">awaiting approval</Badge> : null}
                  </span>
                ),
              },
              { header: 'Client id', cell: (k) => <code>{k.id}</code> },
              {
                header: 'Redirects to',
                cell: (k) => <code>{k.redirectUris.join(' ')}</code>,
              },
              { header: 'Live connections', cell: (k) => String(k.liveConnections) },
              {
                header: 'Last connected',
                cell: (k) => (k.lastUsedAt === null ? 'never' : <Time at={k.lastUsedAt} />),
              },
              {
                header: 'Approve',
                cell: (k) =>
                  owner && k.pending ? (
                    <ConfirmAction
                      action={`${BASE}/clients/approve`}
                      csrf={panel.csrfToken}
                      summary="Approve"
                      confirm="Approve app"
                    >
                      <input type="hidden" name="id" value={k.id} />
                      <p>
                        Anyone signed in here can then connect it. It redirects to{' '}
                        <code>{k.redirectUris.join(' ')}</code>. Asks for a recent sign-in.
                      </p>
                    </ConfirmAction>
                  ) : (
                    '-'
                  ),
              },
              {
                header: 'Delete',
                cell: (k) =>
                  owner ? (
                    <ConfirmAction
                      action={`${BASE}/clients/delete`}
                      csrf={panel.csrfToken}
                      summary="Delete"
                      confirm="Delete client"
                    >
                      <input type="hidden" name="id" value={k.id} />
                      <p>Every connection made through it ends at once. Asks for a recent sign-in.</p>
                    </ConfirmAction>
                  ) : (
                    '-'
                  ),
              },
            ]}
          />
          <Pager label="Clients pages" {...pagerLinks(BASE, clients, { user, state }, 'kcursor')} />
        </Screen>,
      );
    }),
  );

  ui.post(
    '/oauth/settings',
    kit.form('owner', async (c, form) => {
      const value = field(form, 'dcr');
      if (value !== 'on' && value !== 'off') return kit.redirect(BASE, 'invalid');
      const result = await kit.api(c, 'PUT', '/admin/v1/oauth/settings', { dcr: value === 'on' }, form);
      if (result.status !== 200) return kit.fail(c, result, BASE);
      return kit.redirect(BASE, 'saved');
    }),
  );

  ui.post(
    '/oauth/connections/:id/revoke',
    kit.form('admin', async (c, form) => {
      const wanted = field(form, 'user');
      const back = ID.test(wanted) ? `${BASE}?user=${encodeURIComponent(wanted)}` : BASE;
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/connections/${c.req.param('id') ?? ''}`,
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(back, 'revoked');
    }),
  );

  ui.post(
    '/oauth/clients/approve',
    kit.form('owner', async (c, form) => {
      const id = field(form, 'id');
      if (!confirmed(form)) return kit.redirect(BASE);
      if (!/^[\x21-\x7e]{1,512}$/.test(id)) return kit.redirect(BASE, 'invalid');
      const result = await kit.api(
        c,
        'POST',
        withQuery('/admin/v1/oauth/clients/approve', { id }),
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, BASE);
      return kit.redirect(BASE, 'approved');
    }),
  );

  ui.post(
    '/oauth/clients/delete',
    kit.form('owner', async (c, form) => {
      const id = field(form, 'id');
      if (!confirmed(form)) return kit.redirect(BASE);
      if (!/^[\x21-\x7e]{1,512}$/.test(id)) return kit.redirect(BASE, 'invalid');
      const result = await kit.api(
        c,
        'DELETE',
        withQuery('/admin/v1/oauth/clients', { id }),
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, BASE);
      return kit.redirect(BASE, 'deleted');
    }),
  );
}
