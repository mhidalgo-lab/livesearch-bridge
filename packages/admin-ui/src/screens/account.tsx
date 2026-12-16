// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/account`: who the signed-in person is, when they signed in, and how to sign out (this browser, or every browser).
import type { Hono } from 'hono';
import { Card, Checkbox, Facts, Form, Layout, Time } from '../components.tsx';
import type { UiKit } from '../kit.ts';

const ACCOUNT = '/admin/account';

export function registerAccount(ui: Hono, kit: UiKit): void {
  ui.get(
    '/account',
    kit.page('member', (_c, page) => {
      const { panel } = page;
      const { viewer } = panel;
      return page.html(
        <Layout title="Account" panel={panel} current={ACCOUNT} flash={page.flash}>
          <Card id="who" title="Who you are">
            <Facts
              items={[
                ['Name', viewer.name],
                ['Email', viewer.email ?? 'not set'],
                ['Role', viewer.role],
                ['Signed in', <Time at={panel.authAt} />],
                ['Recent sign-in', panel.recentAuth ? 'yes' : 'no (needed for high-impact changes)'],
                ['Session', <code>{panel.sessionId}</code>],
              ]}
            />
            <p>
              <a href={`/auth/reauth?next=${encodeURIComponent(ACCOUNT)}`}>Sign in again</a>
            </p>
          </Card>
          <Card id="sign-out" title="Sign out">
            <Form action="/auth/logout" csrf={panel.csrfToken} label="Sign out">
              <Checkbox
                name="everywhere"
                label="Sign out everywhere"
                hint="Also ends your sessions in every other browser."
              />
              <button type="submit" class="button">
                Sign out
              </button>
            </Form>
          </Card>
        </Layout>,
      );
    }),
  );
}
