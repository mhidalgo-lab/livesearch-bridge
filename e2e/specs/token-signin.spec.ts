// SPDX-License-Identifier: Apache-2.0
// The opt-in token sign-in (LB_PANEL_TOKEN_SIGNIN=on): an admin device token, typed into a password field and posted in
// the body, starts a session. Without the setting the form does not exist and the route answers 404.
import { expect, test } from '../fixtures.ts';
import { SESSION_COOKIE, visit } from '../helpers.ts';

test('an admin token signs in; a wrong one is refused; the field is a password field', async ({
  page,
  tokenServer,
}) => {
  await visit(page, tokenServer, '/auth/login');
  const field = page.locator('#token');
  await expect(field).toHaveAttribute('type', 'password');
  await expect(field).toHaveAttribute('autocomplete', 'off');

  await field.fill('lbt_not-a-real-token');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('did not work');
  expect((await page.context().cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(false);

  const urls: string[] = [];
  page.on('request', (r) => urls.push(r.url()));
  await page.locator('#token').fill(tokenServer.adminToken);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${tokenServer.base}/admin`);
  await expect(page.getByText('Welcome, Olive Hartwell')).toBeVisible();
  // The token travelled in a body, never in an address.
  expect(urls.filter((u) => u.includes(tokenServer.adminToken))).toEqual([]);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Account' }).click();
  await page.getByRole('contentinfo').getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/signed_out/);
});

test('without the setting there is no token form and no route', async ({ page, server }) => {
  const res = await page.request.post(`${server.base}/auth/token`, {
    form: { token: server.adminToken },
    headers: { origin: server.base },
  });
  expect(res.status()).toBe(404);
});
