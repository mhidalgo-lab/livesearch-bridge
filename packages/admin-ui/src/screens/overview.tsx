// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin`: the landing page of everyone signed in. A static welcome with links to the screens the role may open; later
// tasks put their summaries into the cards (they may call the admin API through `kit.api`).
import type { Hono } from 'hono';
import { Card, Layout, LinkButton, navFor } from '../components.tsx';
import type { UiKit } from '../kit.ts';

const OVERVIEW = '/admin';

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
            {navFor(panel.viewer.role)
              .filter((item) => item.href !== OVERVIEW)
              .map((item) => (
                <Card id={`card-${item.href.slice('/admin/'.length)}`} title={item.label}>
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
