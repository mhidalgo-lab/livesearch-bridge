// SPDX-License-Identifier: Apache-2.0
// /admin/scopes: the two-step form for each API kind (choose the kind, then the fields that kind needs), validation
// errors shown with the typed values, "Test scope" against the fake Live Search, editing and deleting.
import { expect, test } from '../fixtures.ts';
import {
  confirmAction,
  expectAccessible,
  expectNoHorizontalScroll,
  flash,
  signIn,
  uniqueName,
  visit,
} from '../helpers.ts';
import {
  adminApi,
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FAKE_TENANT_ID,
  FAKE_VIEW_ID,
  STOREFRONT_SCOPE,
} from '../seed.ts';

type Server = Parameters<typeof adminApi>[0];

async function credential(server: Server, label = 'fir'): Promise<{ id: string; name: string }> {
  const name = uniqueName(label);
  const made = await adminApi<{ id: string }>(server, 'POST', '/credentials', { name, key: FAKE_API_KEY });
  return { id: made.body.id, name };
}

test('the chooser offers each API kind and each leads to a form for that kind', async ({ page, server }) => {
  await signIn(page, server);
  await visit(page, server, '/admin/scopes/new');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New scope');
  const kinds = page.getByRole('link', { name: 'Use this' });
  await expect(kinds).toHaveCount(3);

  await page
    .getByRole('region', { name: 'Live Search (search)' })
    .getByRole('link', { name: 'Use this' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Live Search');
  await expect(page.getByLabel('Credential')).toBeVisible();
  await expect(page.getByLabel('Environment id')).toBeVisible();
  await expect(page.getByLabel('Store view code')).toBeVisible();
  await expect(page.getByLabel('Tenant id')).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);

  await page.getByRole('link', { name: 'Choose another API kind' }).click();
  await page.getByRole('region', { name: 'Catalog Service' }).getByRole('link', { name: 'Use this' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Catalog Service');
  await expect(page.getByLabel('Credential')).toBeVisible();
  await expect(page.getByLabel('Customer group', { exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Choose another API kind' }).click();
  await page
    .getByRole('region', { name: 'Commerce Optimizer' })
    .getByRole('link', { name: 'Use this' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Commerce Optimizer');
  await expect(page.getByLabel('Tenant id')).toBeVisible();
  await expect(page.getByLabel('Catalog view id')).toBeVisible();
  await expect(page.getByLabel('Credential')).toHaveCount(0); // Optimizer uses no key
  await expectAccessible(page);

  // An unknown kind in the address is not a form: the chooser is shown again.
  await page.goto(`${server.base}/admin/scopes/new?api=graphql`);
  await expect(page.getByRole('link', { name: 'Use this' })).toHaveCount(3);
});

test('create a Live Search scope with its credential: saved, checked once and listed', async ({
  page,
  server,
}) => {
  const { id, name: key } = await credential(server);
  const name = uniqueName('summit');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/scopes/new?api=search`);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Credential').selectOption(id);
  await page.getByLabel('Environment id').fill(FAKE_ENVIRONMENT_ID);
  await page.getByLabel('Website code').fill(FAKE_STORE.websiteCode);
  await page.getByLabel('Store code').fill(FAKE_STORE.storeCode);
  await page.getByLabel('Store view code').fill(FAKE_STORE.storeViewCode);
  const before = server.idp.upstream.requests.length;
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page).toHaveURL(`${server.base}/admin/scopes`);
  await expect(flash(page)).toContainText('Check passed');
  expect(server.idp.upstream.requests.length - before).toBe(1);
  const row = page.getByRole('row', { name: new RegExp(name) });
  await expect(row).toContainText('search');
  await expect(row).toContainText('production');
  await expect(row).toContainText(FAKE_ENVIRONMENT_ID);
  await expect(row).toContainText(key);
});

test('create a Catalog Service scope and a Commerce Optimizer scope', async ({ page, server }) => {
  const { id } = await credential(server, 'larch');
  const catalog = uniqueName('catalog');
  const optimizer = uniqueName('optimizer');
  await signIn(page, server);

  await page.goto(`${server.base}/admin/scopes/new?api=catalog-service`);
  await page.getByLabel('Name', { exact: true }).fill(catalog);
  await page.getByLabel('Credential').selectOption(id);
  await page.getByLabel('Environment id').fill(FAKE_ENVIRONMENT_ID);
  await page.getByLabel('Customer group', { exact: true }).fill('0');
  await page.getByLabel('Customer group names (optional)').fill('0=Guest\n2=Wholesale');
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page).toHaveURL(`${server.base}/admin/scopes`);
  await expect(page.getByRole('row', { name: new RegExp(catalog) })).toContainText('catalog-service');

  await page.goto(`${server.base}/admin/scopes/new?api=optimizer`);
  await page.getByLabel('Name', { exact: true }).fill(optimizer);
  await page.getByLabel('Tenant id').fill(FAKE_TENANT_ID);
  await page.getByLabel('Catalog view id').fill(FAKE_VIEW_ID);
  await page.getByLabel('Policies (optional)').fill('Brand=Ridgeline');
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page).toHaveURL(`${server.base}/admin/scopes`);
  const row = page.getByRole('row', { name: new RegExp(optimizer) });
  await expect(row).toContainText('optimizer');
  await expect(row).toContainText(FAKE_TENANT_ID);
  await expect(row).toContainText('none'); // no credential
});

test('invalid input is explained, the form keeps what was typed and stays accessible', async ({
  page,
  server,
}) => {
  const { id } = await credential(server, 'yew');
  await signIn(page, server);

  // A name the panel cannot accept.
  await page.goto(`${server.base}/admin/scopes/new?api=search`);
  await page.getByLabel('Name', { exact: true }).fill('Not Valid');
  await page.getByLabel('Credential').selectOption(id);
  await page.getByLabel('Environment id').fill(FAKE_ENVIRONMENT_ID);
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Not Valid');
  await expect(page.getByLabel('Environment id')).toHaveValue(FAKE_ENVIRONMENT_ID);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);

  // An environment id that is too short.
  await page.goto(`${server.base}/admin/scopes/new?api=catalog-service`);
  await page.getByLabel('Name', { exact: true }).fill(uniqueName('bad'));
  await page.getByLabel('Credential').selectOption(id);
  await page.getByLabel('Environment id').fill('abc');
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Environment id')).toHaveValue('abc');

  // A line that is not Name=Value in the optimizer policies.
  await page.goto(`${server.base}/admin/scopes/new?api=optimizer`);
  await page.getByLabel('Name', { exact: true }).fill(uniqueName('bad'));
  await page.getByLabel('Tenant id').fill(FAKE_TENANT_ID);
  await page.getByLabel('Catalog view id').fill(FAKE_VIEW_ID);
  await page.getByLabel('Policies (optional)').fill('no equals sign here');
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page.getByRole('alert').first()).toContainText('Name=Value');
  await expect(page.getByLabel('Policies (optional)')).toHaveValue('no equals sign here');

  // A tenant id the server refuses (it ends up in a host path).
  await page.getByLabel('Policies (optional)').fill('');
  await page.getByLabel('Tenant id').fill('-not/valid-');
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Tenant id')).toHaveValue('-not/valid-');

  // The same name twice is a conflict, not a silent overwrite.
  const taken = uniqueName('taken');
  await adminApi(server, 'POST', '/scopes', { name: taken, config: STOREFRONT_SCOPE, credentialId: id });
  await page.goto(`${server.base}/admin/scopes/new?api=search`);
  await page.getByLabel('Name', { exact: true }).fill(taken);
  await page.getByLabel('Credential').selectOption(id);
  await page.getByLabel('Environment id').fill(FAKE_ENVIRONMENT_ID);
  await page.getByRole('button', { name: 'Create scope' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue(taken);
});

test('Test scope: Live Search accepts the key, refuses the environment, or shows no products', async ({
  page,
  server,
}) => {
  const { id } = await credential(server, 'pine');
  const good = uniqueName('good');
  const wrongEnvironment = uniqueName('wrong-env');
  const emptyStore = uniqueName('empty');
  const scope = async (name: string, config: Record<string, unknown>) =>
    (await adminApi<{ id: string }>(server, 'POST', '/scopes', { name, config, credentialId: id })).body.id;
  const goodId = await scope(good, STOREFRONT_SCOPE);
  const wrongId = await scope(wrongEnvironment, { ...STOREFRONT_SCOPE, environmentId: 'lb-other-0000-env' });
  const emptyId = await scope(emptyStore, { ...STOREFRONT_SCOPE, storeCode: 'no_such_store' });
  await signIn(page, server);

  // Creating a scope checks its credential, and a credential is checked at most once every two seconds.
  await visit(page, server, `/admin/scopes/${goodId}`);
  await page.waitForTimeout(2_100);
  const before = server.idp.upstream.requests.length;
  await page.getByRole('button', { name: 'Test scope' }).click();
  await expect(flash(page)).toContainText('Check passed: Live Search accepted the key');
  expect(server.idp.upstream.requests.length - before).toBe(1);
  expect(server.idp.upstream.requests.at(-1)?.headers['magento-environment-id']).toBe(FAKE_ENVIRONMENT_ID);

  // A second test of the same credential at once is refused with a clear message, and nothing is sent upstream.
  await page.goto(`${server.base}/admin/scopes/${wrongId}`);
  const sent = server.idp.upstream.requests.length;
  await page.getByRole('button', { name: 'Test scope' }).click();
  await expect(flash(page)).toContainText('checked a moment ago');
  expect(server.idp.upstream.requests.length).toBe(sent);
  await page.waitForTimeout(2_100);
  await page.getByRole('button', { name: 'Test scope' }).click();
  await expect(flash(page)).toContainText('HTTP 401');
  await expect(page.getByRole('alert').first()).toBeVisible();

  await page.goto(`${server.base}/admin/scopes/${emptyId}`);
  await page.waitForTimeout(2_100);
  await page.getByRole('button', { name: 'Test scope' }).click();
  await expect(flash(page)).toContainText('sees no products');
  expect(await page.content()).not.toContain(FAKE_API_KEY);
});

test('edit a scope, keep the form on an invalid change, and delete it', async ({ page, server }) => {
  const { id } = await credential(server, 'oak');
  const name = uniqueName('edit');
  const made = await adminApi<{ id: string }>(server, 'POST', '/scopes', {
    name,
    config: STOREFRONT_SCOPE,
    credentialId: id,
  });
  await signIn(page, server);
  await visit(page, server, `/admin/scopes/${made.body.id}`);
  const settings = page.getByRole('region', { name: 'Settings' });
  await expect(settings.getByLabel('Environment id')).toHaveValue(FAKE_ENVIRONMENT_ID);

  await settings.getByLabel('Environment id').fill('x');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(settings.getByLabel('Environment id')).toHaveValue('x');

  await settings.getByLabel('Environment id').fill(FAKE_ENVIRONMENT_ID);
  await settings.getByLabel('Customer group', { exact: true }).fill('2');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(flash(page)).toBeVisible();
  await expect(settings.getByLabel('Customer group', { exact: true })).toHaveValue('2');

  await confirmAction(page.getByRole('region', { name: 'Delete' }), 'Delete this scope', 'Delete scope');
  await expect(page).toHaveURL(`${server.base}/admin/scopes`);
  await expect(flash(page)).toContainText('Deleted');
  await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
});
