// SPDX-License-Identifier: Apache-2.0
// The `/admin` sub-app. The host mounts it behind its session middleware:
//
//   app.route('/admin', createAdminUi(deps))
//
//   GET /admin                  overview (any signed-in role)
//   GET /admin/account          who I am, sign out
//   GET /admin/audit            audit log with filters (owner, admin)
//   GET /admin/usage            usage per day and tool against quotas (owner, admin)
//   GET /admin/changes[/:id]    proposed changes and their approval (any signed-in role, ADR-0021)
//   GET /admin/assets/:file     static assets (public, hashed names, immutable)
//   ALL /admin/*                signed-in 404 page (signed-out requests: redirect to sign-in)
//
// Screens add their routes in `registerScreens` with `kit.page` / `kit.form` and an entry in `NAV_ITEMS`.
import { Hono } from 'hono';
import { assetResponse } from './assets.ts';
import { createUiKit, requestIdOf, type UiKit } from './kit.ts';
import { errorPage, notFoundPage } from './pages.tsx';
import { registerAccount } from './screens/account.tsx';
import { registerAdminCredentials } from './screens/admin-credentials.tsx';
import { registerAudit } from './screens/audit.tsx';
import { registerChanges } from './screens/changes.tsx';
import { registerConnect } from './screens/connect.tsx';
import { registerConnections } from './screens/connections.tsx';
import { registerCredentials } from './screens/credentials.tsx';
import { registerMe } from './screens/me.tsx';
import { registerMonitors } from './screens/monitors.tsx';
import { registerOAuth } from './screens/oauth.tsx';
import { registerOverview } from './screens/overview.tsx';
import { registerScopes } from './screens/scopes.tsx';
import { registerTokens } from './screens/tokens.tsx';
import { registerUsage } from './screens/usage.tsx';
import { registerUsers } from './screens/users.tsx';
import { registerWorkspaces } from './screens/workspaces.tsx';
import type { AdminUiDeps } from './types.ts';

/** Where the panel is mounted. */
export const ADMIN_UI_BASE: '/admin' = '/admin';

/** Every screen's routes. Add new screens here, before the catch-all. */
function registerScreens(ui: Hono, kit: UiKit): void {
  registerOverview(ui, kit);
  registerAccount(ui, kit);
  registerCredentials(ui, kit);
  registerAdminCredentials(ui, kit);
  registerScopes(ui, kit);
  registerWorkspaces(ui, kit);
  registerMonitors(ui, kit);
  registerUsers(ui, kit);
  registerTokens(ui, kit);
  registerAudit(ui, kit);
  registerChanges(ui, kit);
  registerOAuth(ui, kit);
  registerConnections(ui, kit);
  registerUsage(ui, kit);
  registerMe(ui, kit);
  registerConnect(ui, kit);
}

/** The panel's routes, relative to {@link ADMIN_UI_BASE}. */
export function createAdminUi(deps: AdminUiDeps): Hono {
  const kit = createUiKit(deps);
  const ui = new Hono();

  ui.get('/assets/:file', (c) => assetResponse(c.req.param('file')));

  registerScreens(ui, kit);

  // Anything else under /admin: sign-in first (no page names leak to strangers), then a 404 page.
  ui.all(
    '/*',
    kit.page('member', (_c, page) => notFoundPage(page.panel)),
  );

  ui.onError((_error, c) => errorPage(500, requestIdOf(c, deps.panel(c))));

  return ui;
}
