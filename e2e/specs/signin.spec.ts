// SPDX-License-Identifier: Apache-2.0
// Sign-in and sign-out through the real redirect flow, the session cookie, and who is refused.
import { expect, test } from '../fixtures.ts';
import { SESSION_COOKIE, signIn, visit } from '../helpers.ts';
import { OWNER, PROVIDER_LABEL, STRANGER } from '../server.ts';

test('the chooser lists the provider, and the panel sends a stranger to it', async ({ page, server }) => {
  await visit(page, server, '/auth/login');
  await expect(page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` })).toBeVisible();
  // No token form unless it is turned on.
  await expect(page.locator('#token')).toHaveCount(0);
  await page.goto(`${server.base}/admin/account`);
  await expect(page).toHaveURL(/\/auth\/login\?next=%2Fadmin%2Faccount/);
});

test('sign in, land where you were going, sign out, and the panel is closed again', async ({
  page,
  server,
}) => {
  await page.goto(`${server.base}/admin/account`);
  await page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` }).click();
  await expect(page).toHaveURL(`${server.base}/admin/account`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Account');
  await page.getByRole('contentinfo').getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/auth\/login\?notice=signed_out/);
  await expect(page.getByText('You are signed out.')).toBeVisible();
  expect((await page.context().cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(false);
  await page.goto(`${server.base}/admin`);
  await expect(page).toHaveURL(/\/auth\/login/);
});

test('the session cookie is HttpOnly, SameSite=Lax, host-only and holds no readable data', async ({
  page,
  server,
}) => {
  await signIn(page, server);
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === SESSION_COOKIE);
  expect(session).toBeDefined();
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe('Lax');
  expect(session?.path).toBe('/');
  expect(session?.domain).toBe('localhost'); // host-only: no leading dot
  // Plain http on loopback: no Secure attribute (a https public URL gets Secure and the __Host- prefix, see the unit tests).
  expect(session?.secure).toBe(false);
  expect(session?.expires).toBeGreaterThan(0);
  // JavaScript cannot read it.
  expect(await page.evaluate(() => document.cookie)).not.toContain(SESSION_COOKIE);
  // The login binding and the form cookies of the transaction are gone or short-lived and also HttpOnly.
  for (const c of cookies) expect(c.httpOnly, `cookie ${c.name}`).toBe(true);
  expect(session?.value).not.toContain(OWNER.email);
});

test('a person the provider vouches for but nobody added is refused', async ({ page, server }) => {
  server.idp.user = { ...STRANGER };
  try {
    await page.goto(`${server.base}/auth/login`);
    await page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` }).click();
    await expect(page.getByText('That sign-in was not allowed')).toBeVisible();
    expect((await page.context().cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(false);
    await page.goto(`${server.base}/admin`);
    await expect(page).toHaveURL(/\/auth\/login/);
  } finally {
    server.idp.user = { ...OWNER };
  }
});

test('a provider that refuses ends on a sign-in notice, not in the panel', async ({ page, server }) => {
  server.idp.deny = true;
  try {
    await page.goto(`${server.base}/auth/login`);
    await page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    expect((await page.context().cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(false);
  } finally {
    server.idp.deny = false;
  }
});

test('a callback with a state the server never issued is refused', async ({ page, server }) => {
  const response = await page.goto(`${server.base}/auth/callback/oidc?code=forged&state=forged`);
  expect(response?.status()).toBeGreaterThanOrEqual(300);
  expect((await page.context().cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(false);
});
