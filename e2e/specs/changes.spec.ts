// SPDX-License-Identifier: Apache-2.0
// The write pipeline's approval page (ADR-0021) in a real browser: a change proposed over MCP by a member is approved
// or rejected in the panel; an old sign-in is renewed first; a second-person workspace needs somebody else; a change
// that waited too long cannot be approved. Synthetic outdoor store, fake admin API.
import { adminTestKeys, FAKE_ADMIN_API_KEY } from '../../packages/core/test/harness/index.ts';
import { expect, test } from '../fixtures.ts';
import { confirmAction, flash, reauthenticate, signIn, signInAs, uniqueName, visit } from '../helpers.ts';
import { adminApi, callTool, FAKE_API_KEY, STOREFRONT_SCOPE } from '../seed.ts';
import { OWNER, type TestServer } from '../server.ts';

interface Setup {
  readonly workspace: string;
  readonly member: { sub: string; name: string; email: string };
  readonly token: string;
}

type Created = { id: string };

/** A workspace that may write, a scope with an admin key pair that allows it, and a member with a writes grant. */
async function setup(server: TestServer, writePolicy: 'requester' | 'second-person'): Promise<Setup> {
  const post = async <T = Created>(path: string, body: unknown): Promise<T> =>
    (await adminApi<T>(server, 'POST', path, body)).body;
  const key = await post('/credentials', { name: uniqueName('w-key'), key: FAKE_API_KEY });
  const adminKey = await post('/admin-credentials', {
    name: uniqueName('w-admin'),
    apiKey: FAKE_ADMIN_API_KEY,
    privateKey: (await adminTestKeys()).privatePem,
  });
  const scope = uniqueName('w-scope');
  const made = await post('/scopes', { name: scope, config: STOREFRONT_SCOPE, credentialId: key.id });
  await adminApi(server, 'PUT', `/scopes/${made.id}/admin-credential`, { credentialId: adminKey.id });
  await adminApi(server, 'PATCH', `/scopes/${made.id}`, { adminWrites: true });
  const workspace = uniqueName('writers');
  const ws = await post('/workspaces', {
    name: workspace,
    mode: 'stored',
    groups: ['core', 'writes'],
    tools: null,
    callBudget: 20,
    dailyQuota: null,
    scopes: [scope],
    defaultScope: scope,
  });
  await adminApi(server, 'PATCH', `/workspaces/${ws.id}`, { writePolicy });
  const member = {
    sub: uniqueName('writer-sub'),
    name: `Wren ${uniqueName('w')}`,
    email: `${uniqueName('wren')}@example.com`,
  };
  const user = await post('/users', { name: member.name, email: member.email, role: 'member' });
  // The owner gets a grant too: the second person of a second-person workspace.
  const owners = await adminApi<{ items: { id: string; role: string }[] }>(server, 'GET', '/users?limit=200');
  const owner = owners.body.items.find((u) => u.role === 'owner');
  for (const userId of [user.id, owner?.id]) {
    await post('/grants', {
      workspaceId: ws.id,
      userId,
      scopes: null,
      groups: ['core', 'writes'],
      tools: null,
      callBudget: null,
    });
  }
  const token = await post<{ token: string }>(`/users/${user.id}/tokens`, { name: 'Writer', scope: 'mcp' });
  return { workspace, member, token: token.token };
}

/** The member's assistant proposes a synonym group; answers the path of its approval page. */
async function propose(server: TestServer, s: Setup, word: string): Promise<string> {
  const result = (await callTool(server, s.workspace, s.token, 'create_synonym_group', {
    type: 'equivalent',
    terms: [word, `${word} shelter`],
  })) as { structuredContent?: { approval_url?: string } };
  const url = result.structuredContent?.approval_url;
  if (url === undefined) throw new Error(`no approval page: ${JSON.stringify(result).slice(0, 500)}`);
  return new URL(url).pathname;
}

const mutations = (server: TestServer): number => server.idp.upstream.admin.mutations.length;

test('the person who asked reads the difference and approves a live change', async ({ page, server }) => {
  const s = await setup(server, 'requester');
  const path = await propose(server, s, uniqueName('tent'));
  await signInAs(page, server, s.member);
  await visit(page, server, '/admin/changes');
  await page.getByRole('link', { name: 'Create a synonym group' }).first().click();
  await expect(page).toHaveURL(`${server.base}${path}`);
  await visit(page, server, path);
  await expect(
    page.getByText('LIVE: approving puts this in front of shoppers, at once or when its schedule starts.'),
  ).toBeVisible();
  await expect(page.getByRole('table', { name: 'Every difference, in full' })).toContainText('shelter');
  const before = mutations(server);
  await confirmAction(
    page.locator('#decide-heading').locator('..'),
    'Approve this live change',
    'Approve and make it live',
  );
  await expect(flash(page)).toHaveText('Approved and applied.');
  await expect(page.getByRole('button', { name: 'Reject' })).toHaveCount(0);
  expect(mutations(server)).toBe(before + 1);
});

test('rejecting sends nothing', async ({ page, server }) => {
  const s = await setup(server, 'requester');
  const path = await propose(server, s, uniqueName('stove'));
  await signInAs(page, server, s.member);
  await visit(page, server, path);
  const before = mutations(server);
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect(flash(page)).toHaveText('Rejected. Nothing was changed.');
  expect(mutations(server)).toBe(before);
});

test('an old sign-in is renewed, then the page is shown again', async ({ page, server }) => {
  const s = await setup(server, 'requester');
  const path = await propose(server, s, uniqueName('lamp'));
  await signInAs(page, server, s.member);
  await visit(page, server, path);
  server.ageSessions();
  const before = mutations(server);
  const decide = page.locator('#decide-heading').locator('..');
  await confirmAction(decide, 'Approve this live change', 'Approve and make it live');
  await reauthenticate(page);
  await expect(page).toHaveURL(`${server.base}${path}`);
  expect(mutations(server)).toBe(before);
  await confirmAction(decide, 'Approve this live change', 'Approve and make it live');
  await expect(flash(page)).toHaveText('Approved and applied.');
});

test('a second-person workspace needs somebody other than the requester', async ({ page, server }) => {
  const s = await setup(server, 'second-person');
  const path = await propose(server, s, uniqueName('rope'));
  await signInAs(page, server, s.member);
  await visit(page, server, path);
  await expect(page.getByText('needs a second person')).toBeVisible();
  await expect(page.getByText('Approve this live change')).toHaveCount(0);
  await page.context().clearCookies();
  server.idp.user = { ...OWNER };
  await signIn(page, server);
  await visit(page, server, path);
  await confirmAction(
    page.locator('#decide-heading').locator('..'),
    'Approve this live change',
    'Approve and make it live',
  );
  await expect(flash(page)).toHaveText('Approved and applied.');
});

test('a change that waited too long cannot be approved', async ({ page, server }) => {
  const s = await setup(server, 'requester');
  const path = await propose(server, s, uniqueName('boot'));
  server.ageChanges();
  await signInAs(page, server, s.member);
  await visit(page, server, path);
  await expect(page.getByText('This change has expired')).toBeVisible();
  await expect(page.getByText('Approve this live change')).toHaveCount(0);
});
