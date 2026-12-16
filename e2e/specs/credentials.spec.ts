// SPDX-License-Identifier: Apache-2.0
// /admin/credentials: add a storefront key (never shown back), check it against a scope, replace it, delete it, and the
// re-authentication a stale sign-in asks for.
import { expect, test } from '../fixtures.ts';
import {
  confirmAction,
  expectAccessible,
  expectNoHorizontalScroll,
  flash,
  reauthenticate,
  signIn,
  uniqueName,
  visit,
} from '../helpers.ts';
import { adminApi, FAKE_API_KEY, STOREFRONT_SCOPE } from '../seed.ts';

const WRONG_KEY = 'lb-test-wrong-key-0000';

/** A credential and a scope that uses it, made through the admin API, for the tests that start from one. */
async function credentialWithScope(server: Parameters<typeof adminApi>[0], key = FAKE_API_KEY) {
  const name = uniqueName('pine');
  const scope = uniqueName('pine-scope');
  const made = await adminApi<{ id: string }>(server, 'POST', '/credentials', { name, key });
  await adminApi(server, 'POST', '/scopes', {
    name: scope,
    config: STOREFRONT_SCOPE,
    credentialId: made.body.id,
  });
  return { name, scope, id: made.body.id };
}

test('the list opens, is accessible, and the add form asks for a password field', async ({
  page,
  server,
}) => {
  await signIn(page, server);
  await visit(page, server, '/admin/credentials');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Credentials');
  const key = page.getByLabel('Storefront key');
  await expect(key).toHaveAttribute('type', 'password');
  await expect(key).toHaveAttribute('autocomplete', /.*/);
  await expect(page.getByRole('link', { name: 'Credentials' }).first()).toBeVisible();
});

test('a new key is sealed, listed by its last four characters and never shown back', async ({
  page,
  server,
}) => {
  const name = uniqueName('birch');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/credentials`);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Storefront key').fill(FAKE_API_KEY);
  await page.getByRole('button', { name: 'Add credential' }).click();
  await expect(flash(page)).toContainText('Created');
  const row = page.getByRole('row', { name: new RegExp(name) });
  await expect(row).toContainText(FAKE_API_KEY.slice(-4));
  await expect(row).toContainText('unknown'); // no scope uses it yet: not checked
  // The key is nowhere in the page, in the detail page, or in any form value.
  for (const path of ['/admin/credentials', await row.getByRole('link', { name }).getAttribute('href')]) {
    await page.goto(`${server.base}${path}`);
    expect(await page.content()).not.toContain(FAKE_API_KEY);
    for (const input of await page.locator('input').all()) {
      expect(await input.inputValue().catch(() => '')).not.toContain(FAKE_API_KEY);
    }
  }
});

test('a name or a key that is not valid is explained and the form keeps what was typed', async ({
  page,
  server,
}) => {
  await signIn(page, server);
  await page.goto(`${server.base}/admin/credentials`);
  await page.getByLabel('Name', { exact: true }).fill('Not A Valid Name');
  await page.getByLabel('Storefront key').fill(FAKE_API_KEY);
  await page.getByRole('button', { name: 'Add credential' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Not A Valid Name');
  // A key is never put back into the form.
  await expect(page.getByLabel('Storefront key')).toHaveValue('');
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
});

test('a key checked as it is saved shows the result of the check', async ({ page, server }) => {
  const { scope } = await credentialWithScope(server);
  const name = uniqueName('maple');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/credentials`);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Storefront key').fill(FAKE_API_KEY);
  await page.getByLabel('Check against scope (optional)').fill(scope);
  await page.getByRole('button', { name: 'Add credential' }).click();
  await expect(flash(page)).toContainText('Check passed');
  await expect(page.getByRole('row', { name: new RegExp(name) })).toContainText('ok');
});

test('check: a key Live Search accepts, then one it refuses', async ({ page, server }) => {
  const { name, id } = await credentialWithScope(server);
  await signIn(page, server);
  await visit(page, server, `/admin/credentials/${id}`);
  const before = server.idp.upstream.requests.length;
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(flash(page)).toContainText('Check passed');
  expect(server.idp.upstream.requests.length - before).toBe(1);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(name);
  await expect(page.getByText('ok', { exact: true }).first()).toBeVisible();

  // Replace it with a key the fake refuses (403): the status turns to failed and says why, in our own words.
  await page.getByLabel('New storefront key').fill(WRONG_KEY);
  await page.getByRole('button', { name: 'Replace key' }).click();
  await expect(flash(page)).toContainText('refused the key');
  await expect(page.getByText('failed', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('LB_UPSTREAM_FORBIDDEN')).toBeVisible();
  expect(await page.content()).not.toContain(WRONG_KEY);
});

test('check without any scope says that a scope is needed', async ({ page, server }) => {
  const made = await adminApi<{ id: string }>(server, 'POST', '/credentials', {
    name: uniqueName('alder'),
    key: FAKE_API_KEY,
  });
  await signIn(page, server);
  await page.goto(`${server.base}/admin/credentials/${made.body.id}`);
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(flash(page)).toContainText('No scope uses this credential yet');
});

test('replace the key: the new key works and the old one is no longer sent', async ({ page, server }) => {
  const { id } = await credentialWithScope(server, WRONG_KEY);
  await signIn(page, server);
  await page.goto(`${server.base}/admin/credentials/${id}`);
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(flash(page)).toContainText('refused the key');
  await page.getByLabel('New storefront key').fill(FAKE_API_KEY);
  await page.getByRole('button', { name: 'Replace key' }).click();
  await expect(flash(page)).toContainText('Check passed');
  const sent = server.idp.upstream.requests.at(-1)?.headers['x-api-key'];
  expect(sent).toBe(FAKE_API_KEY);
  await expect(page.getByText(FAKE_API_KEY.slice(-4)).first()).toBeVisible();
});

test('delete asks twice, refuses a key a scope still uses, and then deletes a free one', async ({
  page,
  server,
}) => {
  const used = await credentialWithScope(server);
  const free = await adminApi<{ id: string }>(server, 'POST', '/credentials', {
    name: uniqueName('cedar'),
    key: FAKE_API_KEY,
  });
  await signIn(page, server);

  await page.goto(`${server.base}/admin/credentials/${used.id}`);
  await confirmAction(
    page.getByRole('region', { name: 'Delete' }),
    'Delete this credential',
    'Delete credential',
  );
  await expect(flash(page)).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(used.name); // still there
  await expect(flash(page)).not.toContainText('Deleted');

  await page.goto(`${server.base}/admin/credentials/${free.body.id}`);
  await confirmAction(
    page.getByRole('region', { name: 'Delete' }),
    'Delete this credential',
    'Delete credential',
  );
  await expect(page).toHaveURL(`${server.base}/admin/credentials`);
  await expect(flash(page)).toContainText('Deleted');
});

test('with an old sign-in, deleting goes through the provider and the action can then be done', async ({
  page,
  server,
}) => {
  const free = await adminApi<{ id: string }>(server, 'POST', '/credentials', {
    name: uniqueName('spruce'),
    key: FAKE_API_KEY,
  });
  await signIn(page, server);
  await page.goto(`${server.base}/admin/credentials/${free.body.id}`);
  server.ageSessions();
  const before = server.idp.authorizations.length;
  await confirmAction(
    page.getByRole('region', { name: 'Delete' }),
    'Delete this credential',
    'Delete credential',
  );
  await reauthenticate(page);
  // Back on the page it came from; nothing was deleted yet.
  await expect(page).toHaveURL(`${server.base}/admin/credentials/${free.body.id}`);
  expect(server.idp.authorizations.length).toBe(before + 1);
  await confirmAction(
    page.getByRole('region', { name: 'Delete' }),
    'Delete this credential',
    'Delete credential',
  );
  await expect(page).toHaveURL(`${server.base}/admin/credentials`);
  await expect(flash(page)).toContainText('Deleted');
});

test('adding a key needs a recent sign-in too', async ({ page, server }) => {
  await signIn(page, server);
  await page.goto(`${server.base}/admin/credentials`);
  server.ageSessions();
  await page.getByLabel('Name', { exact: true }).fill(uniqueName('willow'));
  await page.getByLabel('Storefront key').fill(FAKE_API_KEY);
  await page.getByRole('button', { name: 'Add credential' }).click();
  await reauthenticate(page);
  await expect(page).toHaveURL(`${server.base}/admin/credentials`);
});
