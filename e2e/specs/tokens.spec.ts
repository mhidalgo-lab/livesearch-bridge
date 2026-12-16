// SPDX-License-Identifier: Apache-2.0
// /admin/tokens: the list and its user filter, creating a token for a user (the secret is shown once and never cached),
// revoking it, and what an admin sees.
import { expect, test } from '../fixtures.ts';
import {
  confirmAction,
  expectAccessible,
  expectNoHorizontalScroll,
  flash,
  reauthenticate,
  signIn,
  signInAs,
  uniqueName,
  visit,
} from '../helpers.ts';
import { adminApi } from '../seed.ts';
import { OWNER, type TestServer } from '../server.ts';

async function person(server: TestServer, role: 'member' | 'admin', label: string) {
  const name = `${label} ${uniqueName('t')}`;
  const email = `${uniqueName(label.toLowerCase())}@example.com`;
  const made = await adminApi<{ id: string }>(server, 'POST', '/users', { name, email, role });
  return { id: made.body.id, name, email, sub: `sub-${made.body.id}` };
}

const TOKEN = /^lb[a-z]_[A-Za-z0-9_-]{20,}$/;

/** The status of a request with a bearer token (without the panel). */
async function status(server: TestServer, path: string, token: string, method = 'GET'): Promise<number> {
  const response = await fetch(`${server.base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    ...(method === 'POST' ? { body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' } : {}),
  });
  await response.arrayBuffer();
  return response.status;
}

test('the list opens, shows prefixes only and filters by user', async ({ page, server }) => {
  const a = await person(server, 'member', 'Ash');
  const b = await person(server, 'member', 'Bea');
  await adminApi(server, 'POST', `/users/${a.id}/tokens`, { name: 'ash-laptop', scope: 'mcp' });
  await adminApi(server, 'POST', `/users/${b.id}/tokens`, { name: 'bea-tablet', scope: 'mcp' });
  await signIn(page, server);
  await visit(page, server, '/admin/tokens');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tokens');
  await expect(page.getByRole('row', { name: /ash-laptop/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /bea-tablet/ })).toBeVisible();
  expect(await page.getByRole('main').textContent()).not.toMatch(/lb[a-z]_[A-Za-z0-9_-]{30,}/);

  await page.getByLabel('Show the tokens of').selectOption(a.id);
  await page.getByRole('button', { name: 'Filter' }).click();
  await expect(page).toHaveURL(new RegExp(`user=${a.id}`));
  await expect(page.getByRole('row', { name: /ash-laptop/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /bea-tablet/ })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
});

test('create a token: the secret is on the answering page once, never in the address or the cache', async ({
  page,
  server,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.base });
  const made = await person(server, 'member', 'Cal');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/tokens`);
  const form = page.getByRole('region', { name: 'Create a token' });
  await form.getByLabel('For').selectOption(made.id);
  await form.getByLabel('Name', { exact: true }).fill('Trail laptop');
  await form.getByLabel('Lifetime in days').fill('30');
  const answer = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/admin/tokens' && r.request().method() === 'POST',
  );
  await form.getByRole('button', { name: 'Create token' }).click();
  const response = await answer;
  expect(response.status()).toBe(201);
  expect(response.headers()['cache-control']).toContain('no-store');

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Token created');
  const secret = (await page.locator('#token-value').textContent()) ?? '';
  expect(secret).toMatch(TOKEN);
  expect(page.url()).not.toContain(secret);
  await expect(page.getByRole('region', { name: 'Copy the token now' })).toContainText('mcp');
  await expectAccessible(page);
  // (Located by its data attribute: its name changes to "Copied" for two seconds.)
  const copy = page.locator('button[data-copy]');
  await copy.click();
  await expect(copy).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);

  // It works as an agent token (and only there) ...
  expect(await status(server, `/mcp/trailhead`, secret, 'POST')).not.toBe(401);
  expect(await status(server, '/admin/v1/me', secret)).toBe(401);

  // ... and no later page shows it: the list has the prefix, going back does not bring the page up again.
  await page.getByRole('link', { name: 'Back to tokens' }).click();
  const row = page.getByRole('row', { name: /Trail laptop/ });
  await expect(row).toContainText((secret.split('_')[1] ?? '').slice(0, 8)); // the prefix, not the secret
  expect(await page.content()).not.toContain(secret);
  await page.goBack().catch(() => null);
  expect(await page.content()).not.toContain(secret);
  await page.goto(`${server.base}/admin/tokens`);
  expect(await page.content()).not.toContain(secret);
  await page.goto(`${server.base}/admin/audit`);
  expect(await page.content()).not.toContain(secret);
});

test('create an admin token for the owner, use it, revoke it, and it stops at once', async ({
  page,
  server,
}) => {
  await signIn(page, server);
  await page.goto(`${server.base}/admin/tokens`);
  const form = page.getByRole('region', { name: 'Create a token' });
  await form.getByLabel('For').selectOption({ label: `${OWNER.name} (owner)` });
  await form.getByLabel('Name', { exact: true }).fill('CLI script');
  await form.getByLabel('Scope').selectOption('admin');
  await form.getByRole('button', { name: 'Create token' }).click();
  const secret = (await page.locator('#token-value').textContent()) ?? '';
  expect(secret).toMatch(TOKEN);
  expect(await status(server, '/admin/v1/me', secret)).toBe(200);

  await page.getByRole('link', { name: 'Back to tokens' }).click();
  const row = page.getByRole('row', { name: /CLI script/ });
  await expect(row).toContainText('admin');
  await expect(row).toContainText('live');
  await confirmAction(row, 'Revoke', 'Revoke token');
  await expect(flash(page)).toContainText('Revoked');
  await expect(page.getByRole('row', { name: /CLI script/ })).toContainText('revoked');
  expect(await status(server, '/admin/v1/me', secret)).toBe(401);
});

test('a token a person must not have is refused with a reason and nothing is created', async ({
  page,
  server,
}) => {
  const made = await person(server, 'member', 'Dov');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/tokens`);
  const form = page.getByRole('region', { name: 'Create a token' });
  await form.getByLabel('For').selectOption(made.id);
  await form.getByLabel('Name', { exact: true }).fill('Should not exist');
  await form.getByLabel('Scope').selectOption('admin'); // a member cannot hold an admin token
  await form.getByRole('button', { name: 'Create token' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tokens');
  await expect(page.getByRole('row', { name: /Should not exist/ })).toHaveCount(0);
  await expectAccessible(page);
});

test('with an old sign-in, creating a token goes through the provider first', async ({ page, server }) => {
  const made = await person(server, 'member', 'Eli');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/tokens`);
  server.ageSessions();
  const form = page.getByRole('region', { name: 'Create a token' });
  await form.getByLabel('For').selectOption(made.id);
  await form.getByLabel('Name', { exact: true }).fill('After reauth');
  await form.getByRole('button', { name: 'Create token' }).click();
  await reauthenticate(page);
  await expect(page).toHaveURL(`${server.base}/admin/tokens`);
  await expect(page.getByRole('row', { name: /After reauth/ })).toHaveCount(0); // nothing was created by the refused post
});

test('an admin sees and revokes the tokens of members, not those of owners', async ({ page, server }) => {
  const admin = await person(server, 'admin', 'Fay');
  const member = await person(server, 'member', 'Gus');
  const memberToken = await adminApi<{ token: string }>(server, 'POST', `/users/${member.id}/tokens`, {
    name: 'gus-phone',
    scope: 'mcp',
  });
  await signInAs(page, server, { sub: admin.sub, name: admin.name, email: admin.email });
  await visit(page, server, '/admin/tokens');
  await expect(page.getByRole('row', { name: /gus-phone/ })).toBeVisible();
  for (const link of await page.getByRole('table').getByRole('link').allTextContents()) {
    expect(link).not.toBe(OWNER.name);
  }
  // The picker lists everyone; choosing an owner is refused by the server and nothing is created.
  const form = page.getByRole('region', { name: 'Create a token' });
  await form.getByLabel('For').selectOption({ label: `${OWNER.name} (owner)` });
  await form.getByLabel('Name', { exact: true }).fill('Not for an owner');
  await form.getByRole('button', { name: 'Create token' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByRole('row', { name: /Not for an owner/ })).toHaveCount(0);

  await confirmAction(page.getByRole('row', { name: /gus-phone/ }), 'Revoke', 'Revoke token');
  await expect(flash(page)).toContainText('Revoked');
  expect(await status(server, '/mcp/trailhead', memberToken.body.token, 'POST')).toBe(401);
});
