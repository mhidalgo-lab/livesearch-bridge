// SPDX-License-Identifier: Apache-2.0
// /admin/account: who the signed-in person is, re-authentication, signing out everywhere.
import { expect, test } from '../fixtures.ts';
import { signIn, visit } from '../helpers.ts';
import { OWNER } from '../server.ts';

test('the account page shows the person, the role and the session', async ({ page, server }) => {
  await signIn(page, server);
  await visit(page, server, '/admin/account');
  const main = page.getByRole('main');
  await expect(main).toContainText(OWNER.name ?? '');
  await expect(main).toContainText(OWNER.email);
  await expect(main).toContainText('owner');
  await expect(main.locator('time')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Navigation' })).toHaveCount(0);
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Account' }),
  ).toHaveAttribute('aria-current', 'page');
});

test('sign in again goes through the provider and returns to the page', async ({ page, server }) => {
  await signIn(page, server);
  await page.goto(`${server.base}/admin/account`);
  const before = server.idp.authorizations.length;
  await page.getByRole('link', { name: 'Sign in again' }).click();
  await page.getByRole('button', { name: /continue|sign in/i }).click();
  await expect(page).toHaveURL(`${server.base}/admin/account`);
  expect(server.idp.authorizations.length).toBe(before + 1);
  expect(server.idp.authorizations.at(-1)?.get('prompt')).toBe('login');
});

test('signing out everywhere ends the other browser too', async ({ page, server, browser }) => {
  await signIn(page, server);
  const other = await browser.newContext();
  const second = await other.newPage();
  try {
    await signIn(second, server);
    await page.goto(`${server.base}/admin/account`);
    await page.getByLabel('Sign out everywhere').check();
    await page.getByRole('region', { name: 'Sign out' }).getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/signed_out/);
    await second.goto(`${server.base}/admin`);
    await expect(second).toHaveURL(/\/auth\/login/);
  } finally {
    await other.close();
  }
});
