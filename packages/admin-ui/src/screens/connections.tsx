// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/connections` (everyone signed in): the apps a person connected with OAuth (ADR-0019, P6-04) and a way to
// disconnect each. A client's name is what the client said about itself: untrusted text, rendered escaped like
// everything else, and always next to its workspace and the time it was connected. Never a token.
import type { Hono } from 'hono';
import { Card, ConfirmAction, DataTable, Pager, Time } from '../components.tsx';
import { adminPath, pagerLinks, readCursor, type UiKit } from '../kit.ts';
import { type ApiConnection, clientLabel, confirmed, readPage, Screen } from './shared.tsx';

const BASE = '/admin/connections';
/** Most live connections a person may hold (ADR-0019). */
export const MAX_CONNECTIONS = 10;

export function registerConnections(ui: Hono, kit: UiKit): void {
  ui.get(
    '/connections',
    kit.page('member', async (c, page) => {
      const data = await readPage<ApiConnection>(
        kit,
        c,
        '/admin/v1/me/connections',
        { cursor: readCursor(c) },
        '/admin',
      );
      if (data instanceof Response) return data;
      const { panel } = page;
      return page.html(
        <Screen title="Connected apps" panel={panel} current={BASE} flash={page.flash}>
          <p>
            Apps such as claude.ai, the Claude mobile apps or an IDE connect to a workspace after you allow
            them on a consent page. Each connection here can call the tools of its workspace that you can use.
            You can hold at most {MAX_CONNECTIONS}; connecting the same app to the same workspace again
            replaces the old connection. A connection ends by itself 90 days after you allowed it, or after 30
            days unused.
          </p>
          {page.panel.oauth === true ? null : (
            <p>
              OAuth is turned off on this server: no new app can connect, and these connections stop working.
            </p>
          )}
          <DataTable<ApiConnection>
            caption="Your connected apps"
            empty="No app is connected."
            rows={data.items}
            columns={[
              { header: 'App', cell: (r) => clientLabel(r.clientName, r.clientId, r.clientKind) },
              { header: 'Workspace', cell: (r) => r.workspaceName },
              { header: 'Connected', cell: (r) => <Time at={r.createdAt} /> },
              {
                header: 'Last used',
                cell: (r) => (r.lastUsedAt === null ? 'never' : <Time at={r.lastUsedAt} />),
              },
              { header: 'Ends', cell: (r) => <Time at={r.expiresAt} /> },
              {
                header: 'Disconnect',
                cell: (r) => (
                  <ConfirmAction
                    action={`${BASE}/${encodeURIComponent(r.id)}/revoke`}
                    csrf={panel.csrfToken}
                    summary="Disconnect"
                    confirm="Disconnect app"
                  >
                    <p>The app stops working at once and has to ask for your consent again.</p>
                  </ConfirmAction>
                ),
              },
            ]}
          />
          <Pager label="Connected apps pages" {...pagerLinks(BASE, data)} />
          <Card id="device-tokens" title="Apps that take a token instead">
            <p>
              Scripts and clients that accept a fixed header use a device token: see{' '}
              <a href="/admin/me">My access</a> and <a href="/admin/connect">Connect</a>.
            </p>
          </Card>
        </Screen>,
      );
    }),
  );

  ui.post(
    '/connections/:id/revoke',
    kit.form('member', async (c, form) => {
      if (!confirmed(form)) return kit.redirect(BASE);
      const result = await kit.api(
        c,
        'DELETE',
        adminPath`/admin/v1/me/connections/${c.req.param('id') ?? ''}`,
        undefined,
        form,
      );
      if (result.status !== 204) return kit.fail(c, result, BASE);
      return kit.redirect(BASE, 'revoked');
    }),
  );
}
