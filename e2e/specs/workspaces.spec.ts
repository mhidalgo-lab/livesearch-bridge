// SPDX-License-Identifier: Apache-2.0
// /admin/workspaces and the grant pages: create (stored and pass-through), validation, edit, give a user access, narrow
// it, remove it, disable and enable, delete.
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
import { adminApi, FAKE_API_KEY, MEMBER_PERSON, STOREFRONT_SCOPE } from '../seed.ts';

type Server = Parameters<typeof adminApi>[0];

/** Two scopes with a shared credential, and a member, for the tests that need something to grant. */
async function fixtures(server: Server) {
  const key = await adminApi<{ id: string }>(server, 'POST', '/credentials', {
    name: uniqueName('ws-key'),
    key: FAKE_API_KEY,
  });
  const scopes = [uniqueName('lake'), uniqueName('peak')];
  for (const name of scopes) {
    await adminApi(server, 'POST', '/scopes', { name, config: STOREFRONT_SCOPE, credentialId: key.body.id });
  }
  const person = {
    ...MEMBER_PERSON,
    name: `Guide ${uniqueName('g')}`,
    email: `${uniqueName('guide')}@example.com`,
  };
  const user = await adminApi<{ id: string }>(server, 'POST', '/users', {
    name: person.name,
    email: person.email,
    role: 'member',
  });
  return { scopes, person, userId: user.body.id };
}

test('the list and the form open and are accessible', async ({ page, server }) => {
  await signIn(page, server);
  await visit(page, server, '/admin/workspaces');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Workspaces');
  await expect(page.getByRole('row', { name: /trailhead/ })).toBeVisible();
  await page.getByRole('link', { name: 'New workspace' }).click();
  await expect(page).toHaveURL(`${server.base}/admin/workspaces/new`);
  await expectAccessible(page);
  await expect(page.getByRole('radio', { name: /Stored/ })).toBeChecked();
  for (const group of ['core', 'search', 'catalog', 'diagnostics']) {
    await expect(page.getByRole('checkbox', { name: new RegExp(`^${group}:`) })).toBeChecked();
  }
});

test('create a stored workspace: its page shows the address, scopes and limits', async ({ page, server }) => {
  const { scopes } = await fixtures(server);
  const name = uniqueName('camp');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/workspaces/new`);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('checkbox', { name: /^diagnostics:/ }).uncheck();
  await page.getByLabel('Call budget').fill('12');
  await page.getByLabel('Daily quota (optional)').fill('300');
  await page.getByLabel('Scopes', { exact: true }).fill(scopes.join('\n'));
  await page.getByLabel('Default scope (optional)').fill(scopes[0] ?? '');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(flash(page)).toContainText('Created');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(name);
  const facts = page.getByRole('region', { name: 'Overview' });
  await expect(facts).toContainText(`/mcp/${name}`);
  await expect(facts).toContainText('stored');
  await expect(facts).toContainText('enabled');
  await expect(facts).toContainText(scopes.join(', '));
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);

  await page.goto(`${server.base}/admin/workspaces`);
  const row = page.getByRole('row', { name: new RegExp(`${name}`) });
  await expect(row).toContainText('12');
  await expect(row).toContainText('300');
  await expect(row).toContainText('core, search, catalog');
});

test('create a pass-through workspace: no scopes card, scopes are refused', async ({ page, server }) => {
  const name = uniqueName('open');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/workspaces/new`);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('radio', { name: /Pass-through/ }).check();
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(flash(page)).toContainText('Created');
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText('pass-through');
  await expect(page.getByRole('region', { name: 'Scopes' })).toHaveCount(0);
  await expect(page.getByLabel('Default scope (optional)')).toHaveCount(0);
});

test('invalid values are explained and kept in the form', async ({ page, server }) => {
  const { scopes } = await fixtures(server);
  await signIn(page, server);
  await page.goto(`${server.base}/admin/workspaces/new`);

  await page.getByLabel('Name', { exact: true }).fill('Not A Name');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Not A Name');
  await expectAccessible(page);

  await page.getByLabel('Name', { exact: true }).fill(uniqueName('bad'));
  await page.getByLabel('Scopes', { exact: true }).fill(scopes[0] ?? '');
  await page.getByLabel('Default scope (optional)').fill('somewhere-else');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Default scope (optional)')).toHaveValue('somewhere-else');

  await page.getByLabel('Default scope (optional)').fill('');
  await page.getByLabel('Scopes', { exact: true }).fill('no-such-scope');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Scopes', { exact: true })).toHaveValue('no-such-scope');

  await page.getByLabel('Scopes', { exact: true }).fill('');
  await page.getByLabel('Tool allow-list (optional)').fill('whoami\nnot_a_tool');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Tool allow-list (optional)')).toHaveValue('whoami\nnot_a_tool');
});

test('edit the settings and the scopes of a workspace', async ({ page, server }) => {
  const { scopes } = await fixtures(server);
  const name = uniqueName('edit');
  const made = await adminApi<{ id: string }>(server, 'POST', '/workspaces', {
    name,
    mode: 'stored',
    groups: ['core', 'search'],
    tools: null,
    scopes: [scopes[0]],
    defaultScope: scopes[0],
  });
  await signIn(page, server);
  await visit(page, server, `/admin/workspaces/${made.body.id}`);

  const settings = page.getByRole('region', { name: 'Settings' });
  await settings.getByRole('checkbox', { name: /^catalog:/ }).check();
  await settings.getByLabel('Tool allow-list (optional)').fill('whoami\nsearch_products');
  await settings.getByLabel('Call budget').fill('7');
  await settings.getByLabel('Daily quota (optional)').fill('90');
  await settings.getByRole('button', { name: 'Save settings' }).click();
  await expect(flash(page)).toContainText('Saved');
  await expect(settings.getByRole('checkbox', { name: /^catalog:/ })).toBeChecked();
  await expect(settings.getByLabel('Tool allow-list (optional)')).toHaveValue('whoami\nsearch_products');
  await expect(settings.getByLabel('Call budget')).toHaveValue('7');
  await expect(settings.getByLabel('Daily quota (optional)')).toHaveValue('90');

  await settings.getByLabel('Tool allow-list (optional)').fill('not_a_tool');
  await settings.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  // The rejected text stays in the form with the error, so it can be corrected; nothing was saved.
  await expect(settings.getByLabel('Tool allow-list (optional)')).toHaveValue('not_a_tool');
  await visit(page, server, `/admin/workspaces/${made.body.id}`);
  await expect(settings.getByLabel('Tool allow-list (optional)')).toHaveValue('whoami\nsearch_products');

  const scopeCard = page.getByRole('region', { name: 'Scopes' });
  await scopeCard.getByLabel('Scopes', { exact: true }).fill(scopes.join('\n'));
  await scopeCard.getByRole('button', { name: 'Save scopes' }).click();
  await expect(flash(page)).toContainText('Saved');
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText(scopes.join(', '));

  // The default scope must stay in the list.
  await scopeCard.getByLabel('Scopes', { exact: true }).fill(scopes[1] ?? '');
  await scopeCard.getByRole('button', { name: 'Save scopes' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
});

test('give a user access, narrow it, and remove it', async ({ page, server }) => {
  const { scopes, person } = await fixtures(server);
  const name = uniqueName('grant');
  const made = await adminApi<{ id: string }>(server, 'POST', '/workspaces', {
    name,
    mode: 'stored',
    groups: ['core', 'search', 'catalog'],
    tools: null,
    callBudget: 20,
    scopes,
    defaultScope: scopes[0],
  });
  await signIn(page, server);
  await visit(page, server, `/admin/workspaces/${made.body.id}`);

  const who = page.getByRole('region', { name: 'Who has access' });
  await expect(who).toContainText('Nobody has access yet');
  await who.getByLabel('User').selectOption({ label: `${person.name} (member)` });
  await who.getByRole('button', { name: 'Give access' }).click();
  await expect(flash(page)).toContainText('Created');
  const row = page.getByRole('row', { name: new RegExp(person.name) });
  await expect(row).toContainText('all'); // nothing narrowed yet
  await expect(row).toContainText('workspace'); // the workspace's own budget

  // The same person cannot be given access twice.
  await who.getByLabel('User').selectOption({ label: `${person.name} (member)` });
  await who.getByRole('button', { name: 'Give access' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();

  // Narrow: one scope, no catalog tools, a lower budget.
  await row.getByRole('link', { name: person.name }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(person.name);
  await expectAccessible(page);
  const narrow = page.getByRole('region', { name: 'Narrowing' });
  await narrow.getByLabel('Scopes (optional)').fill(scopes[0] ?? '');
  await narrow.getByRole('checkbox', { name: /^core:/ }).check();
  await narrow.getByRole('checkbox', { name: /^search:/ }).check();
  await narrow.getByLabel('Call budget (optional)').fill('5');
  await narrow.getByRole('button', { name: 'Save' }).click();
  await expect(flash(page)).toContainText('Saved');
  await expect(narrow.getByLabel('Scopes (optional)')).toHaveValue(scopes[0] ?? '');
  await expect(narrow.getByLabel('Call budget (optional)')).toHaveValue('5');
  await expect(narrow.getByRole('checkbox', { name: /^catalog:/ })).not.toBeChecked();

  // A grant can only narrow: a scope the workspace does not have is refused.
  await narrow.getByLabel('Scopes (optional)').fill('not-in-this-workspace');
  await narrow.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(narrow.getByLabel('Scopes (optional)')).toHaveValue(scopes[0] ?? '');

  await page.getByRole('link', { name: 'Back to the workspace' }).click();
  const narrowed = page.getByRole('row', { name: new RegExp(person.name) });
  await expect(narrowed).toContainText(scopes[0] ?? '');
  await expect(narrowed).toContainText('5');

  await confirmAction(narrowed, 'Remove', 'Remove access');
  await expect(flash(page)).toContainText('Deleted');
  await expect(page.getByRole('region', { name: 'Who has access' })).toContainText('Nobody has access yet');
});

test('disable stops the workspace for members, enable brings it back', async ({ page, server }) => {
  const { scopes, userId } = await fixtures(server);
  const name = uniqueName('pause');
  const made = await adminApi<{ id: string }>(server, 'POST', '/workspaces', {
    name,
    mode: 'stored',
    groups: ['core'],
    tools: null,
    scopes,
    defaultScope: scopes[0],
  });
  await adminApi(server, 'POST', '/grants', {
    workspaceId: made.body.id,
    userId,
    scopes: null,
    groups: null,
    tools: null,
    callBudget: null,
  });
  const token = await adminApi<{ token: string }>(server, 'POST', `/users/${userId}/tokens`, {
    name: 'e2e',
    scope: 'mcp',
  });
  const reach = async (): Promise<number> =>
    (
      await fetch(`${server.base}/mcp/${name}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token.body.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
    ).status;
  expect(await reach()).not.toBe(404);

  await signIn(page, server);
  await page.goto(`${server.base}/admin/workspaces/${made.body.id}`);
  await confirmAction(
    page.getByRole('region', { name: 'Overview' }),
    'Disable this workspace',
    'Disable workspace',
  );
  await expect(flash(page)).toContainText('Disabled');
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText('disabled');
  expect(await reach()).toBe(404);

  await page.getByRole('button', { name: 'Enable workspace' }).click();
  await expect(flash(page)).toContainText('Enabled');
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText('enabled');
  expect(await reach()).not.toBe(404);
});

test('delete removes the workspace and its grants', async ({ page, server }) => {
  const { userId } = await fixtures(server);
  const name = uniqueName('gone');
  const made = await adminApi<{ id: string }>(server, 'POST', '/workspaces', {
    name,
    mode: 'pass-through',
    groups: ['core'],
    tools: null,
    scopes: [],
    defaultScope: null,
  });
  const grant = await adminApi<{ id: string }>(server, 'POST', '/grants', {
    workspaceId: made.body.id,
    userId,
    scopes: null,
    groups: null,
    tools: null,
    callBudget: null,
  });
  await signIn(page, server);
  await page.goto(`${server.base}/admin/workspaces/${made.body.id}`);
  await confirmAction(
    page.getByRole('region', { name: 'Delete' }),
    'Delete this workspace',
    'Delete workspace',
  );
  await expect(page).toHaveURL(`${server.base}/admin/workspaces`);
  await expect(flash(page)).toContainText('Deleted');
  await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
  const gone = await adminApi(server, 'GET', `/grants/${grant.body.id}`, undefined, () => true);
  expect(gone.status).toBe(404);
});
