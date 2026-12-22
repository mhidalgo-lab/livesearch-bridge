// SPDX-License-Identifier: Apache-2.0
// The pictures of docs/guide/admin.md. `pnpm docs:screenshots` builds, then runs this file with LB_E2E_SCREENSHOTS=1, which
// makes `shot` write docs/guide/img/admin/<name>.png (without it, `shot` does nothing and these tests only check the
// pages open). A screen that lands later adds its picture here: sign in, open the page, `await shot(page, '<screen>')`,
// then reference the file from the guide. Keep them to the synthetic outdoor-store data of the fixtures.
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures.ts';
import { shot, signIn, signInAs } from '../helpers.ts';
import { MEMBER_PERSON } from '../seed.ts';
import { OWNER, PROVIDER_LABEL, type TestServer } from '../server.ts';

// The screens of the management pages come from the populated `store` server (e2e/seed.ts): the synthetic outdoor store
// with its credential, three scopes, two workspaces, four people, a device token and a few dozen tool calls.
// What still changes on every run is rewritten in the page before the picture is taken: times and ids (by `shot`),
// the prefixes and secrets of tokens, setup codes, and the calendar days of the usage page.
const FIXED_DAY = '2026-03-14';
const FIXED_FROM = '2026-02-13';
const FIXED_BASE = 'http://localhost:8787'; // the random port of the throwaway server
const FIXED_PREFIX = 'x8Kq2mTz4Rd';
const FIXED_SECRET = 'lbt_Example0000000000000000000000000000';

/** Replaces text in every text node of the page (and in `aria-label`-free table captions, which are text nodes too). */
async function rewrite(page: Page, pairs: readonly (readonly [string, string])[]): Promise<void> {
  await page.evaluate((replacements) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      let text = node.nodeValue ?? '';
      for (const [from, to] of replacements) text = text.split(from).join(to);
      if (text !== (node.nodeValue ?? '')) node.nodeValue = text;
    }
  }, pairs);
}

/** The calendar days of the usage page: today and the first day of its range. */
const usageDays = (): (readonly [string, string])[] => {
  const day = (offset: number): string =>
    new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
  return [
    [day(29), FIXED_FROM],
    [day(0), FIXED_DAY],
  ];
};

/** The random prefix of every token in a table with a "Prefix" or "Starts with" column. */
async function fixTokenPrefixes(page: Page): Promise<void> {
  await page.evaluate((fixed) => {
    for (const table of document.querySelectorAll('table')) {
      const headers = [...table.querySelectorAll('th')].map((h) => h.textContent?.trim());
      const at = headers.findIndex((h) => h === 'Prefix' || h === 'Starts with');
      if (at < 0) continue;
      for (const row of table.querySelectorAll('tbody tr')) {
        const code = row.querySelectorAll('td')[at]?.querySelector('code');
        if (code) code.textContent = fixed;
      }
    }
  }, FIXED_PREFIX);
}

/** The values of an opened audit row that differ per run (row number, ids, duration). */
async function fixAuditDetails(page: Page): Promise<void> {
  await page.evaluate(
    ([id]) => {
      const fixed: Record<string, string> = {
        Row: '42',
        Request: id ?? '',
        Token: id ?? '',
        Duration: '3 ms',
      };
      for (const dt of document.querySelectorAll('.row-detail dt')) {
        const value = fixed[dt.textContent?.trim() ?? ''];
        const dd = dt.nextElementSibling;
        if (value !== undefined && dd) dd.textContent = value;
      }
    },
    ['0b6f2f1e-3c1d-4a52-9c1e-5d8a7b4e9a10'],
  );
}

/** Rows of every table in a fixed order (by their text): equal-time rows otherwise come in the order of random ids. */
async function sortRows(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const body of document.querySelectorAll('table tbody')) {
      const rows = [...body.querySelectorAll('tr')];
      rows.sort((a, b) => (a.textContent ?? '').localeCompare(b.textContent ?? ''));
      for (const r of rows) body.append(r);
    }
  });
}

/** Opens the panel as the owner, after someone else may have signed in through the same fake provider. */
async function asOwner(page: Page, server: TestServer): Promise<void> {
  server.idp.user = { ...OWNER };
  await signIn(page, server);
}

test.describe('@screenshots', () => {
  test('sign-in', async ({ page, server }) => {
    await page.goto(`${server.base}/auth/login`);
    await expect(page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` })).toBeVisible();
    await shot(page, 'sign-in');
  });

  test('sign-in with token', async ({ page, tokenServer }) => {
    await page.goto(`${tokenServer.base}/auth/login`);
    await expect(page.locator('#token')).toBeVisible();
    await shot(page, 'sign-in-token');
  });

  test('first-owner setup', async ({ page, server }) => {
    await page.goto(`${server.base}/auth/setup`);
    await expect(page.getByLabel('Setup code')).toBeVisible();
    await shot(page, 'setup');
  });

  test('overview', async ({ page, server }) => {
    await signIn(page, server);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview');
    await shot(page, 'overview');
  });

  test('account', async ({ page, server }) => {
    await signIn(page, server);
    await page.goto(`${server.base}/admin/account`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Account');
    await shot(page, 'account');
  });

  // ---------------------------------------------------------------------------------- management screens (owner)

  test('credentials', async ({ page, store }) => {
    const { server, data } = store;
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/credentials`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Credentials');
    await expect(page.getByRole('row', { name: /summit-key/ })).toContainText('ok');
    await shot(page, 'credentials', { fullPage: true });
    await page.goto(`${server.base}/admin/credentials/${data.credentialId}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('summit-key');
    await shot(page, 'credential', { fullPage: true });
  });

  test('scopes', async ({ page, store }) => {
    const { server, data } = store;
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/scopes`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Scopes');
    await expect(page.getByRole('row', { name: /summit-optimizer/ })).toBeVisible();
    await shot(page, 'scopes');
    await page.goto(`${server.base}/admin/scopes/new`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('New scope');
    await shot(page, 'scope-new');
    await page.goto(`${server.base}/admin/scopes/new?api=search`);
    await expect(page.getByLabel('Environment id')).toBeVisible();
    await shot(page, 'scope-form', { fullPage: true });
    await page.goto(`${server.base}/admin/scopes/${data.scopeIds['summit']}`);
    // The seed checked this key a moment ago, and repeated checks are limited.
    await expect(async () => {
      await page.getByRole('button', { name: 'Test scope' }).click();
      await expect(page.locator('.flash')).toContainText('Check passed', { timeout: 1000 });
    }).toPass({ timeout: 20_000 });
    await shot(page, 'scope', { fullPage: true });
  });

  test('workspaces and grants', async ({ page, store }) => {
    const { server, data } = store;
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/workspaces`);
    await expect(page.getByRole('row', { name: /base-camp/ })).toBeVisible();
    await sortRows(page);
    await shot(page, 'workspaces');
    await page.goto(`${server.base}/admin/workspaces/new`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('New workspace');
    await shot(page, 'workspace-new', { fullPage: true });
    await page.goto(`${server.base}/admin/workspaces/${data.workspaceIds['base-camp']}`);
    await expect(page.getByRole('region', { name: 'Who has access' })).toContainText(MEMBER_PERSON.name);
    await sortRows(page);
    await shot(page, 'workspace', { fullPage: true });
    await page.getByRole('link', { name: MEMBER_PERSON.name }).first().click();
    await expect(page.getByRole('region', { name: 'Narrowing' })).toBeVisible();
    await sortRows(page);
    await shot(page, 'grant', { fullPage: true });
  });

  test('users', async ({ page, store, browser }) => {
    const { server, data } = store;
    // Theo has signed in once, so his page lists a session and a bound identity.
    const other = await browser.newContext();
    try {
      await signInAs(await other.newPage(), server, MEMBER_PERSON);
    } finally {
      await other.close();
    }
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/users`);
    await expect(page.getByRole('row', { name: /Maya Trekker/ })).toContainText('admin');
    await sortRows(page);
    await shot(page, 'users', { fullPage: true });
    await page.goto(`${server.base}/admin/users/${data.userIds[MEMBER_PERSON.name]}`);
    await expect(page.getByRole('region', { name: 'Sessions', exact: true })).toBeVisible();
    await sortRows(page);
    await shot(page, 'user', { fullPage: true });
  });

  test('audit', async ({ page, store }) => {
    const { server } = store;
    await asOwner(page, server);
    // The log of the search tool: three calls, one of them refused. (The unfiltered log also holds the sign-ins of
    // whatever ran before, so its newest rows would differ from run to run.)
    await page.goto(`${server.base}/admin/audit?tool=search_products`);
    await expect(page.getByRole('table', { name: /Audit rows \(3 on this page\)/ })).toBeVisible();
    await page
      .getByRole('table', { name: /Audit rows/ })
      .locator('tbody tr')
      .first()
      .getByText('Details', { exact: true })
      .click();
    await fixAuditDetails(page);
    await shot(page, 'audit', { fullPage: true });
  });

  test('usage', async ({ page, store }) => {
    const { server } = store;
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/usage`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Usage');
    await rewrite(page, usageDays());
    await shot(page, 'usage', { fullPage: true });
  });

  // ---------------------------------------------------------------------------------- a member's screens

  test('my access', async ({ page, store }) => {
    const { server } = store;
    await signInAs(page, server, MEMBER_PERSON);
    await page.goto(`${server.base}/admin/me`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('My access');
    await expect(page.getByRole('table', { name: 'Your device tokens' })).toContainText('Laptop agent');
    await fixTokenPrefixes(page);
    await shot(page, 'me', { fullPage: true });
  });

  test('tokens', async ({ page, store }) => {
    const { server } = store;
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/tokens`);
    await expect(page.getByRole('row', { name: /Laptop agent/ })).toBeVisible();
    await fixTokenPrefixes(page);
    await sortRows(page);
    await shot(page, 'tokens', { fullPage: true });
  });

  // The pictures below create things (a token, a setup code): keep them last, so none of the pictures above shows them.
  test('connect', async ({ page, store }) => {
    const { server } = store;
    await signInAs(page, server, MEMBER_PERSON);
    await page.goto(`${server.base}/admin/connect?workspace=base-camp`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connect');
    await rewrite(page, [[server.base, FIXED_BASE]]);
    await shot(page, 'connect', { fullPage: true });
    await page.getByRole('button', { name: 'Create token for this snippet' }).click();
    const secret = (await page.locator('#device-token').textContent()) ?? '';
    expect(secret).toMatch(/^lb[a-z]_/);
    await rewrite(page, [
      [secret, FIXED_SECRET],
      [server.base, FIXED_BASE],
    ]);
    await shot(page, 'connect-token', { fullPage: true });
  });

  test('a token is created and shown once', async ({ page, store }) => {
    const { server, data } = store;
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/tokens`);
    const form = page.getByRole('region', { name: 'Create a token' });
    await form.getByLabel('For').selectOption(data.userIds['Priya Fellwalker'] ?? '');
    await form.getByLabel('Name', { exact: true }).fill('Trail laptop');
    await form.getByRole('button', { name: 'Create token' }).click();
    const secret = (await page.locator('#token-value').textContent()) ?? '';
    expect(secret).toMatch(/^lb[a-z]_/);
    await rewrite(page, [[secret, FIXED_SECRET]]);
    await shot(page, 'token-created');
  });

  test('a setup code is created and shown once', async ({ page, store }) => {
    const { server, data } = store;
    await asOwner(page, server);
    await page.goto(`${server.base}/admin/users/${data.userIds['Maya Trekker']}`);
    await page
      .getByRole('region', { name: 'Setup code' })
      .getByRole('button', { name: 'Create setup code' })
      .click();
    const code = (await page.locator('#setup-code-value').textContent()) ?? '';
    expect(code).toMatch(/^lbs_/);
    await rewrite(page, [[code, 'lbs_Example0000000000000000000000000000']]);
    await shot(page, 'setup-code');
  });
});
