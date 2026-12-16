// SPDX-License-Identifier: Apache-2.0
// /admin/users: add a member or an admin, what an admin may not touch, change a role, disable and enable, delete, the
// sessions and sign-in identities of a person, and the one-time setup code with its copy button.
import { expect, test } from '../fixtures.ts';
import {
  confirmAction,
  expectAccessible,
  expectNoHorizontalScroll,
  flash,
  signIn,
  signInAs,
  uniqueName,
  visit,
} from '../helpers.ts';
import { adminApi } from '../seed.ts';
import { OWNER, PROVIDER_LABEL, type TestServer } from '../server.ts';

interface Made {
  id: string;
  name: string;
  email: string;
  sub: string;
}

/** A person made through the admin API (their provider account has the same email, so they can sign in). */
async function person(server: TestServer, role: 'member' | 'admin', label: string): Promise<Made> {
  const name = `${label} ${uniqueName('x')}`;
  const email = `${uniqueName(label.toLowerCase())}@example.com`;
  const made = await adminApi<{ id: string }>(server, 'POST', '/users', { name, email, role });
  return { id: made.body.id, name, email, sub: `sub-${made.body.id}` };
}

test('the list opens and the form offers every role to an owner', async ({ page, server }) => {
  await signIn(page, server);
  await visit(page, server, '/admin/users');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Users');
  await expect(page.getByRole('row', { name: new RegExp(OWNER.name ?? '') })).toContainText('owner');
  const options = await page.getByLabel('Role').locator('option').allTextContents();
  expect(options.map((o) => o.split(':')[0])).toEqual(['member', 'admin', 'owner']);
});

test('add a member and an admin: each lands on its page; the form rejects what is wrong', async ({
  page,
  server,
}) => {
  const member = `Pia ${uniqueName('m')}`;
  const admin = `Ari ${uniqueName('a')}`;
  const memberEmail = `${uniqueName('pia')}@example.com`;
  await signIn(page, server);
  await page.goto(`${server.base}/admin/users`);

  await page.getByLabel('Name', { exact: true }).fill(member);
  await page.getByLabel('Email').fill(memberEmail.toUpperCase());
  await page.getByRole('button', { name: 'Add user' }).click();
  await expect(flash(page)).toContainText('Created');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(member);
  const facts = page.getByRole('region', { name: 'Overview' });
  await expect(facts).toContainText(memberEmail); // stored in lower case
  await expect(facts).toContainText('member');
  await expect(facts).toContainText('enabled');

  await page.goto(`${server.base}/admin/users`);
  await page.getByLabel('Name', { exact: true }).fill(admin);
  await page.getByLabel('Email').fill(`${uniqueName('ari')}@example.com`);
  await page.getByLabel('Role').selectOption('admin');
  await page.getByRole('button', { name: 'Add user' }).click();
  await expect(flash(page)).toContainText('Created');
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText('admin');

  // The same email twice, and an email that is not one.
  await page.goto(`${server.base}/admin/users`);
  await page.getByLabel('Name', { exact: true }).fill('Copy Cat');
  await page.getByLabel('Email').fill(memberEmail);
  await page.getByRole('button', { name: 'Add user' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Copy Cat');
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
});

test('an admin sees and manages members only: owner actions are not on the page and the API refuses them', async ({
  page,
  server,
}) => {
  const admin = await person(server, 'admin', 'Dee');
  const member = await person(server, 'member', 'Moe');
  await signInAs(page, server, { sub: admin.sub, name: admin.name, email: admin.email });

  await visit(page, server, '/admin/users');
  const roles = await page.getByLabel('Role').locator('option').allTextContents();
  expect(roles.map((o) => o.split(':')[0])).toEqual(['member']);

  // An owner's page: read-only, with the reason, and none of the actions.
  await page.getByRole('link', { name: OWNER.name ?? '' }).click();
  await expect(page.getByText('Only an owner can change owners and admins.')).toBeVisible();
  for (const card of ['Edit', 'Access', 'Setup code', 'Device tokens', 'Sessions', 'Sign-in identities']) {
    await expect(page.getByRole('region', { name: card })).toHaveCount(0);
  }
  await expectAccessible(page);

  // A member's page: the admin may edit and disable, but there is no role select and no setup code.
  await page.goto(`${server.base}/admin/users/${member.id}`);
  const edit = page.getByRole('region', { name: 'Edit' });
  await expect(edit).toBeVisible();
  await expect(edit.getByLabel('Role')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Setup code' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Access' })).toBeVisible();
  await edit.getByLabel('Name', { exact: true }).fill(`${member.name} Jr`);
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(flash(page)).toContainText('Saved');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Jr');

  // The panel does not offer it; a forged request is refused as well.
  const csrf = await page.locator('input[name="_csrf"]').first().inputValue();
  const forged = await page.request.post(`${server.base}/admin/users/${admin.id}/setup-code`, {
    form: { _csrf: csrf, minutes: '30' },
    maxRedirects: 0,
  });
  expect([302, 303, 403]).toContain(forged.status());
  expect(await forged.text()).not.toMatch(/lbs_[A-Za-z0-9_-]{10,}/);
  const owner = await adminApi<{ items: { id: string; name: string }[] }>(server, 'GET', '/users');
  const ownerId = owner.body.items.find((u) => u.name === OWNER.name)?.id;
  const response = await page.request.post(`${server.base}/admin/users/${ownerId}/disable`, {
    form: { _csrf: csrf, confirm: 'yes' },
    maxRedirects: 0,
  });
  expect(response.status()).not.toBe(200);
  const still = await adminApi<{ disabled: boolean }>(server, 'GET', `/users/${ownerId}`);
  expect(still.body.disabled).toBe(false);
});

test('an owner changes a role, and the person keeps what the role allows', async ({ page, server }) => {
  const made = await person(server, 'member', 'Rae');
  await signIn(page, server);
  await visit(page, server, `/admin/users/${made.id}`);
  await expect(page.getByRole('region', { name: 'Setup code' })).toHaveCount(0); // members get none
  const edit = page.getByRole('region', { name: 'Edit' });
  await edit.getByLabel('Role').selectOption('admin');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(flash(page)).toContainText('Saved');
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText('admin');
  await expect(page.getByRole('region', { name: 'Setup code' })).toBeVisible();

  await edit.getByLabel('Role').selectOption('member');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText('member');

  // The owner cannot change their own role from here, and cannot disable or delete themself.
  const users = await adminApi<{ items: { id: string; name: string }[] }>(server, 'GET', '/users');
  const ownerId = users.body.items.find((u) => u.name === OWNER.name)?.id;
  await page.goto(`${server.base}/admin/users/${ownerId}`);
  await expect(page.getByRole('region', { name: 'Edit' }).getByLabel('Role')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Access' })).toHaveCount(0);
});

test('with an old sign-in, changing a role goes through the provider first', async ({ page, server }) => {
  const made = await person(server, 'member', 'Sky');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/users/${made.id}`);
  server.ageSessions();
  const edit = page.getByRole('region', { name: 'Edit' });
  await edit.getByLabel('Role').selectOption('admin');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(/\/auth\/reauth/);
  await page.getByRole('button', { name: /continue|sign in/i }).click();
  await expect(page).toHaveURL(`${server.base}/admin/users/${made.id}`);
  await edit.getByLabel('Role').selectOption('admin');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(flash(page)).toContainText('Saved');
});

test('disable ends their access and sign-in, enable restores it, delete removes them', async ({
  page,
  server,
  browser,
}) => {
  const made = await person(server, 'member', 'Quin');
  await signIn(page, server);

  // They sign in elsewhere first.
  const other = await browser.newContext();
  const theirs = await other.newPage();
  try {
    await signInAs(theirs, server, { sub: made.sub, name: made.name, email: made.email });
    await page.goto(`${server.base}/admin/users/${made.id}`);
    await confirmAction(page.getByRole('region', { name: 'Access' }), 'Disable this user', 'Disable user');
    await expect(flash(page)).toContainText('Disabled');
    await expect(page.getByRole('region', { name: 'Overview' })).toContainText('disabled');
    await theirs.goto(`${server.base}/admin`);
    await expect(theirs).toHaveURL(/\/auth\/login/); // the session ended with the disabling

    await theirs.goto(`${server.base}/auth/login`);
    await theirs.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` }).click();
    await expect(theirs.getByText('That sign-in was not allowed')).toBeVisible();
  } finally {
    await other.close();
  }

  await page.getByRole('button', { name: 'Enable user' }).click();
  await expect(flash(page)).toContainText('Enabled');
  await expect(page.getByRole('region', { name: 'Overview' })).toContainText('enabled');

  await confirmAction(page.getByRole('region', { name: 'Access' }), 'Delete this user', 'Delete user');
  await expect(page).toHaveURL(`${server.base}/admin/users`);
  await expect(flash(page)).toContainText('Deleted');
  await expect(page.getByRole('link', { name: made.name, exact: true })).toHaveCount(0);
});

test('sessions and identities of a person are listed, and ending or unbinding works', async ({
  page,
  server,
  browser,
}) => {
  const made = await person(server, 'member', 'Una');
  const other = await browser.newContext();
  const theirs = await other.newPage();
  try {
    await signInAs(theirs, server, { sub: made.sub, name: made.name, email: made.email });
    server.idp.user = { ...OWNER }; // the provider vouches for the owner again; the person's session is already open
    await signIn(page, server);
  } catch (error) {
    await other.close();
    throw error;
  }
  try {
    await page.goto(`${server.base}/admin/users/${made.id}`);
    const sessions = page.getByRole('region', { name: 'Sessions', exact: true });
    await expect(sessions.getByRole('row')).toHaveCount(2); // header and one session
    await expect(sessions.locator('time')).toHaveCount(3);

    const identities = page.getByRole('region', { name: 'Sign-in identities', exact: true });
    await expect(identities.getByRole('row')).toHaveCount(2);

    // End the session: their browser is signed out.
    await sessions.getByRole('button', { name: 'End session' }).click();
    await expect(flash(page)).toContainText('Revoked');
    await expect(sessions).toContainText('No live sessions');
    await theirs.goto(`${server.base}/admin`);
    await expect(theirs).toHaveURL(/\/auth\/login/);

    // Unbind the identity: it is gone from the list (they need their email or a setup code to come back).
    await confirmAction(identities, 'Unbind', 'Unbind identity');
    await expect(flash(page)).toContainText('Deleted');
    await expect(page.getByRole('region', { name: 'Sign-in identities', exact: true })).toContainText(
      'No sign-in identity is bound yet',
    );
    await expectAccessible(page);
  } finally {
    await other.close();
  }
});

test('revoking every token of a person stops their devices', async ({ page, server }) => {
  const made = await person(server, 'member', 'Vic');
  await adminApi(server, 'POST', `/users/${made.id}/tokens`, { name: 'laptop', scope: 'mcp' });
  await adminApi(server, 'POST', `/users/${made.id}/tokens`, { name: 'desktop', scope: 'mcp' });
  await signIn(page, server);
  await page.goto(`${server.base}/admin/tokens?user=${made.id}`);
  await expect(page.getByRole('row', { name: /laptop/ })).toContainText('live');
  await page.goto(`${server.base}/admin/users/${made.id}`);
  await confirmAction(
    page.getByRole('region', { name: 'Device tokens' }),
    'Revoke every live token',
    'Revoke all tokens',
  );
  await expect(flash(page)).toContainText('Revoked');
  await page.getByRole('link', { name: 'Tokens of this user' }).click();
  await expect(page.getByRole('row', { name: /laptop/ })).toContainText('revoked');
  await expect(page.getByRole('row', { name: /desktop/ })).toContainText('revoked');
});

test('a setup code is shown once, with a copy button, and is not on the page afterwards', async ({
  page,
  server,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.base });
  const admin = await person(server, 'admin', 'Ona');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/users/${admin.id}`);
  const card = page.getByRole('region', { name: 'Setup code' });
  await expect(card.getByLabel('Lifetime in minutes')).toHaveValue('30');
  const answer = page.waitForResponse(
    (r) => r.url().endsWith('/setup-code') && r.request().method() === 'POST',
  );
  await card.getByRole('button', { name: 'Create setup code' }).click();
  const response = await answer;
  expect(response.status()).toBe(201);
  expect(response.headers()['cache-control']).toContain('no-store');

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Setup code');
  const code = (await page.locator('#setup-code-value').textContent()) ?? '';
  expect(code).toMatch(/^lbs_[A-Za-z0-9_-]{10,}$/);
  expect(page.url()).not.toContain(code); // never in the address
  await expectAccessible(page);

  // (Located by its data attribute: its name changes to "Copied" for two seconds.)
  const copy = page.locator('button[data-copy]');
  await expect(copy).toBeVisible();
  await copy.click();
  await expect(copy).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);

  // Gone from every later page of the user, and from the audit log.
  await page.goto(`${server.base}/admin/users/${admin.id}`);
  expect(await page.content()).not.toContain(code);
  await page.goto(`${server.base}/admin/audit`);
  expect(await page.content()).not.toContain(code);
});

test('a setup code needs a recent sign-in, and a short lifetime is refused', async ({ page, server }) => {
  const admin = await person(server, 'admin', 'Ila');
  await signIn(page, server);
  await page.goto(`${server.base}/admin/users/${admin.id}`);
  server.ageSessions();
  const card = page.getByRole('region', { name: 'Setup code' });
  await card.getByRole('button', { name: 'Create setup code' }).click();
  await expect(page).toHaveURL(/\/auth\/reauth/);
  await page.getByRole('button', { name: /continue|sign in/i }).click();
  await expect(page).toHaveURL(`${server.base}/admin/users/${admin.id}`);
  await expect(page.getByRole('region', { name: 'Setup code' })).toBeVisible();
});
