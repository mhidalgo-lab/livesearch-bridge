// SPDX-License-Identifier: Apache-2.0
// A member in the panel: only Changes, My access, Connect and Account; every management page refuses; device tokens of their own
// (shown once, revoked), personal scopes where a workspace allows them, and the Connect snippets with the token filled
// in once and never in an address.
import { expect, test } from '../fixtures.ts';
import {
  confirmAction,
  expectAccessible,
  expectNoHorizontalScroll,
  flash,
  navLinks,
  reauthenticate,
  signInAs,
  uniqueName,
  visit,
} from '../helpers.ts';
import { adminApi, FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE, STOREFRONT_SCOPE } from '../seed.ts';
import type { TestServer } from '../server.ts';

const TOKEN = /^lb[a-z]_[A-Za-z0-9_-]{20,}$/;
const PLACEHOLDER = 'YOUR_DEVICE_TOKEN';

interface Member {
  id: string;
  name: string;
  email: string;
  sub: string;
  /** workspace name -> id */
  workspaces: Record<string, string>;
}

/** A member with access to a stored workspace (and a pass-through one), made through the admin API. */
async function member(
  server: TestServer,
  options: { memberScopes?: boolean; passThrough?: boolean } = {},
): Promise<Member> {
  const key = await adminApi<{ id: string }>(server, 'POST', '/credentials', {
    name: uniqueName('m-key'),
    key: FAKE_API_KEY,
  });
  const scope = uniqueName('m-scope');
  await adminApi(server, 'POST', '/scopes', {
    name: scope,
    config: STOREFRONT_SCOPE,
    credentialId: key.body.id,
  });
  const name = `Mona ${uniqueName('m')}`;
  const email = `${uniqueName('mona')}@example.com`;
  const user = await adminApi<{ id: string }>(server, 'POST', '/users', { name, email, role: 'member' });
  const workspaces: Record<string, string> = {};
  const make = async (body: Record<string, unknown>) => {
    const made = await adminApi<{ id: string }>(server, 'POST', '/workspaces', body);
    workspaces[String(body['name'])] = made.body.id;
    await adminApi(server, 'POST', '/grants', {
      workspaceId: made.body.id,
      userId: user.body.id,
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
    });
  };
  await make({
    name: uniqueName('stored'),
    mode: 'stored',
    groups: ['core', 'search'],
    tools: null,
    callBudget: 15,
    dailyQuota: 200,
    scopes: [scope],
    defaultScope: scope,
    memberScopes: options.memberScopes === true,
  });
  if (options.passThrough === true) {
    await make({
      name: uniqueName('byok'),
      mode: 'pass-through',
      groups: ['core'],
      tools: null,
      scopes: [],
      defaultScope: null,
    });
  }
  return { id: user.body.id, name, email, sub: `sub-${user.body.id}`, workspaces };
}

const asMember = (m: Member) => ({ sub: m.sub, name: m.name, email: m.email });

/** The status of a request that carries only a device token. */
async function mcpStatus(server: TestServer, workspace: string, token: string): Promise<number> {
  const response = await fetch(`${server.base}/mcp/${workspace}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  await response.arrayBuffer();
  return response.status;
}

test('a member sees only My access, Connect and Account', async ({ page, server }) => {
  const m = await member(server);
  await signInAs(page, server, asMember(m));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview');
  expect((await navLinks(page)).map((l) => l.href)).toEqual([
    '/admin/changes',
    '/admin/me',
    '/admin/connect',
    '/admin/account',
  ]);
  await expect(page.getByRole('main')).toContainText(`Welcome, ${m.name}`);
  // The overview offers the same three and nothing else.
  await expect(page.getByRole('main').getByRole('link')).toHaveText([
    'Open Changes',
    'Open My access',
    'Open Connect',
    'Open Account',
  ]);
  for (const path of ['/admin/me', '/admin/connect', '/admin/account']) {
    await visit(page, server, path);
    await expect(page.getByRole('main')).toBeVisible();
  }
});

test('every management page refuses a member, and so does the admin API', async ({ page, server }) => {
  const m = await member(server);
  await signInAs(page, server, asMember(m));
  const paths = [
    '/admin/credentials',
    '/admin/scopes',
    '/admin/scopes/new',
    '/admin/workspaces',
    '/admin/workspaces/new',
    '/admin/users',
    `/admin/users/${m.id}`,
    '/admin/tokens',
    '/admin/audit',
    '/admin/usage',
  ];
  for (const path of paths) {
    await visit(page, server, path, 403);
    await expect(page.getByRole('main')).not.toContainText(/lb[a-z]_/);
    // No management link on the refusal page either.
    expect((await navLinks(page)).map((l) => l.href)).toEqual([
      '/admin/changes',
      '/admin/me',
      '/admin/connect',
      '/admin/account',
    ]);
  }
  // A forged post is refused the same way.
  const csrf = await page
    .goto(`${server.base}/admin/me`)
    .then(() => page.locator('input[name="_csrf"]').first().inputValue());
  const forged = await page.request.post(`${server.base}/admin/users`, {
    form: { _csrf: csrf, name: 'Sneaky', role: 'admin' },
    maxRedirects: 0,
  });
  expect([302, 303, 403]).toContain(forged.status());
  const users = await adminApi<{ items: { name: string }[] }>(server, 'GET', '/users');
  expect(users.body.items.some((u) => u.name === 'Sneaky')).toBe(false);
  // The session cookie opens nothing under the management API.
  for (const path of ['/admin/v1/users', '/admin/v1/credentials', '/admin/v1/audit']) {
    const response = await page.request.get(`${server.base}${path}`);
    expect([401, 403], path).toContain(response.status());
  }
});

test('My access lists the workspaces and what is offered in each', async ({ page, server }) => {
  const m = await member(server, { passThrough: true });
  const [stored, byok] = Object.keys(m.workspaces);
  await signInAs(page, server, asMember(m));
  await visit(page, server, '/admin/me');
  const table = page.getByRole('table', { name: /Workspaces you can use/ });
  const row = table.getByRole('row', { name: new RegExp(stored ?? '') });
  await expect(row).toContainText('stored');
  await expect(row).toContainText('core, search');
  await expect(row).toContainText('15');
  await expect(row).toContainText('200');
  await expect(row).toContainText('not allowed here'); // personal scopes
  await expect(table.getByRole('row', { name: new RegExp(byok ?? '') })).toContainText('your own key');
  await expect(page.getByRole('link', { name: 'Connect a tool' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'My sessions' })).toContainText('this browser');
  await expectNoHorizontalScroll(page);
});

test('create a device token: shown once, never cached, usable, then revoked', async ({
  page,
  server,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.base });
  const m = await member(server);
  const [workspace] = Object.keys(m.workspaces);
  await signInAs(page, server, asMember(m));
  await page.goto(`${server.base}/admin/me`);
  const card = page.getByRole('region', { name: 'My devices and tokens' });
  await card.getByLabel('Name', { exact: true }).fill('Work laptop');
  await card.getByLabel('Days it stays valid').fill('45');
  const answer = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/admin/me/tokens' && r.request().method() === 'POST',
  );
  await card.getByRole('button', { name: 'Create token' }).click();
  const response = await answer;
  expect(response.headers()['cache-control']).toContain('no-store');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Token created');
  const secret = (await page.locator('#device-token').textContent()) ?? '';
  expect(secret).toMatch(TOKEN);
  expect(page.url()).not.toContain(secret);
  await expectAccessible(page);
  const copy = page.locator('button[data-copy]');
  await copy.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
  expect(await mcpStatus(server, workspace ?? '', secret)).not.toBe(401);

  await page.goto(`${server.base}/admin/me`);
  expect(await page.content()).not.toContain(secret);
  const row = page.getByRole('row', { name: /Work laptop/ });
  await expect(row).toContainText('live');
  await expect(row).toContainText((secret.split('_')[1] ?? '').slice(0, 8));
  await row.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(flash(page)).toContainText('Revoked');
  await expect(page.getByRole('row', { name: /Work laptop/ })).toContainText('revoked');
  expect(await mcpStatus(server, workspace ?? '', secret)).toBe(401);
});

test('with an old sign-in, creating a token goes through the provider first', async ({ page, server }) => {
  const m = await member(server);
  await signInAs(page, server, asMember(m));
  await page.goto(`${server.base}/admin/me`);
  server.ageSessions();
  const card = page.getByRole('region', { name: 'My devices and tokens' });
  await card.getByLabel('Name', { exact: true }).fill('After reauth');
  await card.getByRole('button', { name: 'Create token' }).click();
  await reauthenticate(page);
  await expect(page).toHaveURL(`${server.base}/admin/me`);
});

test('personal scopes: not offered until a workspace allows them, then add, check, replace the key and delete', async ({
  page,
  server,
}) => {
  const m = await member(server);
  const [workspace] = Object.entries(m.workspaces)[0] ?? [];
  const workspaceId = m.workspaces[workspace ?? ''] ?? '';
  await signInAs(page, server, asMember(m));
  await page.goto(`${server.base}/admin/me`);
  const card = page.getByRole('region', { name: 'My personal scopes' });
  await expect(card).toContainText('None of your workspaces allows personal scopes');
  await expect(card.getByLabel('Storefront API key')).toHaveCount(0);

  // An owner allows them on the workspace.
  await adminApi(server, 'PATCH', `/workspaces/${workspaceId}`, { memberScopes: true });
  await page.goto(`${server.base}/admin/me`);
  await expect(card.getByLabel('Storefront API key')).toHaveAttribute('type', 'password');

  // Invalid input is explained and the key is not put back.
  const name = uniqueName('mine');
  await card.locator('input[name="name"]').fill(name);
  await card.getByLabel('Environment id').fill('x');
  await card.getByLabel('Storefront API key').fill(FAKE_API_KEY);
  await card.getByRole('button', { name: 'Add and check' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(card.getByLabel('Environment id')).toHaveValue('x');
  await expect(card.getByLabel('Storefront API key')).toHaveValue('');
  await expectAccessible(page);

  // A good one: saved, checked once against the fake and listed with the last characters of the key.
  await card.getByLabel('Environment id').fill(FAKE_ENVIRONMENT_ID);
  await card.getByLabel('Website code').fill(FAKE_STORE.websiteCode);
  await card.getByLabel('Store code').fill(FAKE_STORE.storeCode);
  await card.getByLabel('Store view code').fill(FAKE_STORE.storeViewCode);
  await card.getByLabel('Storefront API key').fill(FAKE_API_KEY);
  const before = server.idp.upstream.requests.length;
  await card.getByRole('button', { name: 'Add and check' }).click();
  await expect(flash(page)).toContainText('Created');
  expect(server.idp.upstream.requests.length - before).toBe(1);
  expect(server.idp.upstream.requests.at(-1)?.headers['x-api-key']).toBe(FAKE_API_KEY);
  const row = page
    .getByRole('table', { name: 'Your personal scopes' })
    .getByRole('row', { name: new RegExp(name) });
  await expect(row).toContainText(FAKE_ENVIRONMENT_ID);
  await expect(row).toContainText(FAKE_API_KEY.slice(-4));
  await expect(row).toContainText('works');
  expect(await page.content()).not.toContain(FAKE_API_KEY);
  // The workspace list now offers it as one of the member's own.
  await expect(
    page
      .getByRole('table', { name: /Workspaces you can use/ })
      .getByRole('row', { name: new RegExp(workspace ?? '') }),
  ).toContainText(name);

  // Its page: state, the same configuration, a key that can be replaced.
  await row.getByRole('link', { name: 'Edit' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(name);
  await expectAccessible(page);
  await page
    .getByRole('region', { name: 'Replace the key' })
    .getByLabel('New storefront API key')
    .fill('lb-test-wrong-key-0000');
  await page
    .getByRole('region', { name: 'Replace the key' })
    .getByRole('button', { name: 'Replace and check' })
    .click();
  // The scope was checked when it was added, under ten seconds ago: the new key is saved, and checked later.
  await expect(flash(page)).toContainText('the new settings are not checked yet');
  await expect(page.getByRole('region', { name: 'State' })).toContainText('not checked');
  expect(await page.content()).not.toContain('lb-test-wrong-key-0000');

  // A check is allowed every ten seconds, and a key change does not reset that.
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(flash(page)).toContainText('checked a moment ago');
  await page.waitForTimeout(10_500);
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(flash(page)).toContainText('Checked');
  await expect(page.getByRole('region', { name: 'State' })).toContainText('failed');

  await page.waitForTimeout(10_500);
  await page
    .getByRole('region', { name: 'Replace the key' })
    .getByLabel('New storefront API key')
    .fill(FAKE_API_KEY);
  await page
    .getByRole('region', { name: 'Replace the key' })
    .getByRole('button', { name: 'Replace and check' })
    .click();
  await expect(flash(page)).toContainText('Saved');
  await expect(page.getByRole('region', { name: 'State' })).toContainText('works');

  // Save the configuration and delete the scope (the stored key goes with it).
  const config = page.getByRole('region', { name: 'Configuration' });
  await config.getByLabel('Customer group').fill('2');
  await config.getByRole('button', { name: 'Save and check' }).click();
  await expect(flash(page)).toContainText('Saved');
  await confirmAction(
    page.getByRole('region', { name: 'Delete' }),
    'Delete this personal scope',
    'Delete scope',
  );
  await expect(page).toHaveURL(`${server.base}/admin/me`);
  await expect(flash(page)).toContainText('Deleted');
  await expect(
    page.getByRole('table', { name: 'Your personal scopes' }).getByRole('row', { name: new RegExp(name) }),
  ).toHaveCount(0);
});

test('adding a personal scope needs a recent sign-in', async ({ page, server }) => {
  const m = await member(server, { memberScopes: true });
  await signInAs(page, server, asMember(m));
  await page.goto(`${server.base}/admin/me`);
  server.ageSessions();
  const card = page.getByRole('region', { name: 'My personal scopes' });
  await card.locator('input[name="name"]').fill(uniqueName('late'));
  await card.getByLabel('Environment id').fill(FAKE_ENVIRONMENT_ID);
  await card.getByLabel('Storefront API key').fill(FAKE_API_KEY);
  await card.getByRole('button', { name: 'Add and check' }).click();
  await reauthenticate(page);
  await expect(page).toHaveURL(`${server.base}/admin/me`);
});

test('Connect: a snippet for each client with a placeholder, and the token filled in once, never in an address', async ({
  page,
  server,
}) => {
  const m = await member(server, { passThrough: true });
  const [stored, byok] = Object.keys(m.workspaces) as [string, string];
  await signInAs(page, server, asMember(m));
  await visit(page, server, `/admin/connect?workspace=${stored}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connect');

  // The address of the chosen workspace, and a snippet per client, none with a real token.
  await expect(page.locator('#mcp-url')).toHaveText(`${server.base}/mcp/${stored}`);
  const clients = ['Claude Code', 'Claude Desktop', 'VS Code', 'Cursor', 'Windsurf', 'Other clients'];
  for (const client of clients) {
    await expect(page.getByRole('heading', { level: 3, name: client })).toBeVisible();
  }
  const snippets = page.locator('pre code');
  await expect(snippets).toHaveCount(clients.length);
  const placeholders = (await snippets.allTextContents()).filter((t) => t.includes(PLACEHOLDER));
  expect(placeholders.length).toBeGreaterThanOrEqual(4); // VS Code asks for the token instead
  expect(await page.content()).not.toMatch(/lb[a-z]_[A-Za-z0-9_-]{30,}/);

  // The second workspace is picked with a query that holds only its name; its snippets carry the key headers.
  await page.getByRole('form', { name: 'Pick a workspace' }).getByLabel('Workspace').selectOption(byok);
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(page).toHaveURL(`${server.base}/admin/connect?workspace=${byok}`);
  await expect(page.locator('#mcp-url')).toHaveText(`${server.base}/mcp/${byok}`);
  expect((await snippets.allTextContents()).join('\n')).toMatch(/LB-Api-Key/);
  await page.goto(`${server.base}/admin/connect?workspace=${stored}`);

  // Create a token for the snippet: it is on this answer, in the snippets, and nowhere else.
  const answer = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/admin/connect/token' && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Create token for this snippet' }).click();
  const response = await answer;
  expect(response.headers()['cache-control']).toContain('no-store');
  const secret = (await page.locator('#device-token').textContent()) ?? '';
  expect(secret).toMatch(TOKEN);
  expect(page.url()).toBe(`${server.base}/admin/connect/token`);
  const filled = (await snippets.allTextContents()).filter((t) => t.includes(secret));
  expect(filled.length).toBeGreaterThanOrEqual(4);
  expect(await mcpStatus(server, stored, secret)).not.toBe(401);
  await expectAccessible(page);

  // A visit afterwards shows the placeholder again.
  await page.goto(`${server.base}/admin/connect?workspace=${stored}`);
  expect(await page.content()).not.toContain(secret);
  await expect(page.locator('pre code').first()).toContainText(/YOUR_DEVICE_TOKEN|<token>/);
  // The token is the member's own: it is listed under My access, with its generated name.
  await page.goto(`${server.base}/admin/me`);
  await expect(page.getByRole('row', { name: new RegExp(`Connect ${stored}`) })).toContainText('live');
});

test("Connect without any workspace says so, and Account is the member's own", async ({ page, server }) => {
  const name = `Nia ${uniqueName('n')}`;
  const email = `${uniqueName('nia')}@example.com`;
  const made = await adminApi<{ id: string }>(server, 'POST', '/users', { name, email, role: 'member' });
  await signInAs(page, server, { sub: `sub-${made.body.id}`, name, email });
  await visit(page, server, '/admin/connect');
  await expect(page.getByText('You have no workspace to connect to yet')).toBeVisible();
  await visit(page, server, '/admin/me');
  await expect(
    page.getByRole('cell', { name: 'You have no access to any workspace yet. Ask an administrator.' }),
  ).toBeVisible();
  await visit(page, server, '/admin/account');
  await expect(page.getByRole('main')).toContainText(name);
  await expect(page.getByRole('main')).toContainText('member');
});

// The device-token form and the personal-scope form both post a field `name`: their ids must still differ, or a label
// points at the other form's field.
test('the form fields of My access have unique ids', async ({ page, server }) => {
  const m = await member(server, { memberScopes: true });
  await signInAs(page, server, asMember(m));
  await page.goto(`${server.base}/admin/me`);
  const duplicates = await page.evaluate(() => {
    const seen = new Map<string, number>();
    for (const e of document.querySelectorAll('[id]')) seen.set(e.id, (seen.get(e.id) ?? 0) + 1);
    return [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  });
  expect(duplicates).toEqual([]);
});
