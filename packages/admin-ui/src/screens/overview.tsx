// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin`: the landing page of everyone signed in. A static welcome with links to the screens the role may open; later
// tasks put their summaries into the cards (they may call the admin API through `kit.api`).
import type { Hono } from 'hono';
import { Card, Layout, LinkButton, navFor } from '../components.tsx';
import type { UiKit } from '../kit.ts';

const OVERVIEW = '/admin';

/** What each screen is for, in one sentence (no counts: a count would scan a table on every visit). */
const ABOUT: Readonly<Record<string, string>> = Object.freeze({
  '/admin/credentials': 'Storefront keys, sealed on the server: add, replace, check, delete.',
  '/admin/scopes': 'Data spaces of Live Search: API kind, environment, store codes; test a scope.',
  '/admin/workspaces': 'What agents connect to: scopes, tool groups, budgets, and who has access.',
  '/admin/users': 'People, roles, sessions and sign-in identities; setup codes for owners and admins.',
  '/admin/tokens': 'Device tokens of every user: create, revoke.',
  '/admin/audit': 'What happened: tool calls, admin changes and sign-ins.',
  '/admin/usage': 'How much each workspace used.',
  '/admin/oauth': 'OAuth clients, every connected app, and whether apps may register themselves.',
  '/admin/connections': 'Apps you connected with OAuth (claude.ai, mobile, IDEs): see and disconnect them.',
  '/admin/changes': 'Changes assistants proposed to the store: read the exact difference, approve or reject.',
  '/admin/me': 'The workspaces you can use.',
  '/admin/connect': 'How to connect your tools to this server.',
  '/admin/account': 'Your sign-in, and signing out.',
});

export function registerOverview(ui: Hono, kit: UiKit): void {
  ui.get(
    '/',
    kit.page('member', (_c, page) => {
      const { panel } = page;
      const manages = panel.viewer.role !== 'member';
      return page.html(
        <Layout title="Overview" panel={panel} current={OVERVIEW} flash={page.flash}>
          <p>
            Welcome, <strong>{panel.viewer.name}</strong>.{' '}
            {manages
              ? 'This is the control panel of your team server.'
              : 'Here you find the access you were given and how to connect your tools.'}
          </p>
          <div class="cards">
            {navFor(panel.viewer.role, { oauth: panel.oauth })
              .filter((item) => item.href !== OVERVIEW)
              .map((item) => (
                <Card id={`card-${item.href.slice('/admin/'.length)}`} title={item.label}>
                  <p>{ABOUT[item.href] ?? ''}</p>
                  <p>
                    <LinkButton href={item.href} variant="secondary">
                      {`Open ${item.label}`}
                    </LinkButton>
                  </p>
                </Card>
              ))}
          </div>
        </Layout>,
      );
    }),
  );
}
