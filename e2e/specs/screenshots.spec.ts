// SPDX-License-Identifier: Apache-2.0
// The pictures of docs/guide/admin.md. `pnpm docs:screenshots` builds, then runs this file with LB_E2E_SCREENSHOTS=1, which
// makes `shot` write docs/guide/img/admin/<name>.png (without it, `shot` does nothing and these tests only check the
// pages open). A screen that lands later adds its picture here: sign in, open the page, `await shot(page, '<screen>')`,
// then reference the file from the guide. Keep them to the synthetic outdoor-store data of the fixtures.
import { expect, test } from '../fixtures.ts';
import { shot, signIn } from '../helpers.ts';
import { PROVIDER_LABEL } from '../server.ts';

test.describe('@screenshots', () => {
  test('sign-in', async ({ page, server }) => {
    await page.goto(`${server.base}/auth/login`);
    await expect(page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` })).toBeVisible();
    await shot(page, 'sign-in');
  });

  test('sign-in with token', async ({ page, tokenServer }) => {
    await page.goto(`${tokenServer.base}/auth/login`);
    await expect(page.locator('#token')).toBeVisible();
    await shot(page, 'sign-in-token');
  });

  test('first-owner setup', async ({ page, server }) => {
    await page.goto(`${server.base}/auth/setup`);
    await expect(page.getByLabel('Setup code')).toBeVisible();
    await shot(page, 'setup');
  });

  test('overview', async ({ page, server }) => {
    await signIn(page, server);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview');
    await shot(page, 'overview');
  });

  test('account', async ({ page, server }) => {
    await signIn(page, server);
    await page.goto(`${server.base}/admin/account`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Account');
    await shot(page, 'account');
  });
});
