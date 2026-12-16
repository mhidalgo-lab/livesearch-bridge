// SPDX-License-Identifier: Apache-2.0
// First-owner setup: the code from `livesearch-bridge admin setup-code`, typed into /auth/setup, the real redirect flow
// through the (fake) identity provider, and a session as the owner. Each test has its own server whose owner is NOT
// bound yet, so this is the only spec that starts one by hand.
import { test as base } from '@playwright/test';
import { expect } from '../fixtures.ts';
import { SESSION_COOKIE, visit } from '../helpers.ts';
import { PROVIDER_LABEL, startServer, type TestServer } from '../server.ts';

const test = base.extend<{ fresh: TestServer }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires the first argument to be a destructuring pattern.
  fresh: async ({}, use) => {
    const server = await startServer();
    await use(server);
    await server.stop();
  },
});

test('the setup code binds the owner through the provider redirect and starts a session', async ({
  page,
  fresh,
}) => {
  await visit(page, fresh, '/auth/setup');
  await page.getByLabel('Setup code').fill(fresh.setupCode());
  await page.getByRole('radio', { name: PROVIDER_LABEL }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(`${fresh.base}/admin`);
  await expect(page.getByText('Welcome, Olive Hartwell')).toBeVisible();
  // The provider was really asked: one authorization request, with PKCE and a state.
  expect(fresh.idp.authorizations).toHaveLength(1);
  const q = fresh.idp.authorizations[0];
  expect(q?.get('code_challenge_method')).toBe('S256');
  expect(q?.get('state')).toBeTruthy();
  expect((await page.context().cookies()).some((c) => c.name === SESSION_COOKIE)).toBe(true);
});

test('a setup code works once; a wrong one is refused and never travels in a URL', async ({
  page,
  fresh,
}) => {
  const code = fresh.setupCode();
  await page.goto(`${fresh.base}/auth/setup`);
  await page.getByLabel('Setup code').fill(code);
  await page.getByRole('radio', { name: PROVIDER_LABEL }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(`${fresh.base}/admin`);
  const urls: string[] = [];
  page.on('request', (r) => urls.push(r.url()));

  // Sign out, then try the used code again.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Account' }).click();
  await page.getByRole('contentinfo').getByRole('button', { name: 'Sign out' }).click();
  await page.goto(`${fresh.base}/auth/setup`);
  await page.getByLabel('Setup code').fill(code);
  await page.getByRole('radio', { name: PROVIDER_LABEL }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('alert')).toContainText('not valid');
  expect(page.url()).toBe(`${fresh.base}/auth/setup`);
  expect(urls.filter((u) => u.includes(code))).toEqual([]);
});
