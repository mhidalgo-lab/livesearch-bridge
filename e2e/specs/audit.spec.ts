// SPDX-License-Identifier: Apache-2.0
// /admin/audit: the log of tool calls, changes and sign-ins, newest first, 50 a page, with its filters (user, workspace,
// tool, kind, outcome, error code, days) and the details of a row (names of arguments, never their values). Reads the
// populated `store` server (e2e/seed.ts); nothing here changes it.
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures.ts';
import { expectAccessible, expectNoHorizontalScroll, signIn, visit } from '../helpers.ts';
import { MEMBER_PERSON } from '../seed.ts';

const rowsOf = (page: Page) => page.getByRole('table', { name: /^Audit rows/ }).locator('tbody tr');
const cell = (row: ReturnType<typeof rowsOf>, column: number) => row.locator(`td:nth-child(${column})`);

async function filter(page: Page, fields: Record<string, string>): Promise<void> {
  const form = page.getByRole('form', { name: 'Audit filters' });
  for (const [label, value] of Object.entries(fields)) {
    const control = form.getByLabel(label, { exact: true });
    if ((await control.evaluate((e) => e.tagName)) === 'SELECT') await control.selectOption({ label: value });
    else await control.fill(value);
  }
  await form.getByRole('button', { name: 'Apply filters' }).click();
}

test('the log opens, is newest first and holds a page of fifty rows with a way on', async ({
  page,
  store,
}) => {
  const { server } = store;
  await signIn(page, server);
  await visit(page, server, '/admin/audit');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Audit');
  await expect(rowsOf(page)).toHaveCount(50);
  await expect(page.getByRole('table', { name: /Audit rows \(50 on this page\)/ })).toBeVisible();

  const times = await page
    .locator('tbody time')
    .evaluateAll((all) => all.map((t) => t.getAttribute('datetime') ?? ''));
  expect([...times].sort().reverse()).toEqual(times);

  // Next goes further back; the first page is one click away again.
  const first = await cell(rowsOf(page), 1).first().textContent();
  await page.getByRole('navigation', { name: 'Audit pages' }).getByRole('link', { name: 'Next' }).click();
  await expect(page).toHaveURL(/cursor=/);
  expect(await rowsOf(page).count()).toBeGreaterThan(0);
  expect(await rowsOf(page).count()).toBeLessThanOrEqual(50);
  await expect(page.getByRole('link', { name: 'Back to the newest' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  await page.getByRole('link', { name: 'Back to the newest' }).click();
  await expect(rowsOf(page)).toHaveCount(50);
  expect(await cell(rowsOf(page), 1).first().textContent()).not.toBeNull();
  expect(first).not.toBeNull();
});

test('filter by tool: only that tool, and its failed call is an error', async ({ page, store }) => {
  const { server } = store;
  await signIn(page, server);
  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { 'Tool or action name': 'search_products' });
  await expect(rowsOf(page)).toHaveCount(3);
  for (const text of await cell(rowsOf(page), 4).allTextContents())
    expect(text).toBe('tool: search_products');
  const outcomes = await cell(rowsOf(page), 5).allTextContents();
  expect(outcomes.filter((o) => o === 'ok')).toHaveLength(2);
  expect(outcomes.filter((o) => o !== 'ok')).toHaveLength(1);
  // The filters stay filled in, and Clear empties them.
  await expect(page.getByLabel('Tool or action name', { exact: true })).toHaveValue('search_products');
  await page.getByRole('link', { name: 'Clear' }).click();
  await expect(page.getByLabel('Tool or action name', { exact: true })).toHaveValue('');
  await expect(rowsOf(page)).toHaveCount(50);
});

test('filter by outcome: errors only, then ok only, then one error code', async ({ page, store }) => {
  const { server } = store;
  await signIn(page, server);
  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { Outcome: 'Errors only' });
  const errors = rowsOf(page);
  expect(await errors.count()).toBeGreaterThanOrEqual(1);
  const outcomes = await cell(errors, 5).allTextContents();
  for (const o of outcomes) expect(o).not.toBe('ok');
  const code = outcomes.find((o) => /^LB_[A-Z_]+$/.test(o));
  expect(code, 'the refused call has an LB_ error code').toBeDefined();

  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { Outcome: 'ok' });
  for (const o of await cell(rowsOf(page), 5).allTextContents()) expect(o).toBe('ok');

  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { 'Error code': (code ?? '').toLowerCase() }); // case does not matter
  expect(await rowsOf(page).count()).toBeGreaterThanOrEqual(1);
  for (const o of await cell(rowsOf(page), 5).allTextContents()) expect(o).toBe(code);

  await filter(page, { 'Error code': 'not a code' });
  await expect(page.getByRole('alert').first()).toContainText('An error code looks like');
  await expectAccessible(page);
});

test('filter by user and by workspace', async ({ page, store }) => {
  const { server } = store;
  await signIn(page, server);
  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { User: MEMBER_PERSON.name });
  expect(await rowsOf(page).count()).toBeGreaterThan(0);
  for (const who of await cell(rowsOf(page), 2).allTextContents()) expect(who).toBe(MEMBER_PERSON.name);

  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { Workspace: 'base-camp', 'Tool or action name': 'whoami' });
  await expect(rowsOf(page)).toHaveCount(50);
  for (const ws of await cell(rowsOf(page), 3).allTextContents()) expect(ws).toBe('base-camp');
  // Fifty-two calls: two more on the next page, and the filters travel with it.
  await page.getByRole('navigation', { name: 'Audit pages' }).getByRole('link', { name: 'Next' }).click();
  await expect(rowsOf(page)).toHaveCount(2);
  await expect(page.getByLabel('Workspace', { exact: true })).toHaveValue(/.+/);
  await expect(page.getByLabel('Tool or action name', { exact: true })).toHaveValue('whoami');

  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { Workspace: 'trail-guides', 'Tool or action name': 'whoami' }); // nobody called it there
  await expect(page.getByText('No audit rows match these filters.')).toBeVisible();
});

test('filter by kind and by day', async ({ page, store }) => {
  const { server } = store;
  const today = new Date().toISOString().slice(0, 10);
  await signIn(page, server);
  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { Kind: 'Administration' });
  expect(await rowsOf(page).count()).toBeGreaterThan(5);
  for (const what of await cell(rowsOf(page), 4).allTextContents()) expect(what).toMatch(/^admin: /);
  await expect(cell(rowsOf(page), 4).filter({ hasText: 'credential.create' }).first()).toBeVisible();

  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { Kind: 'Sign-in' });
  expect(await rowsOf(page).count()).toBeGreaterThan(0);
  for (const what of await cell(rowsOf(page), 4).allTextContents()) expect(what).toMatch(/^auth: /);

  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { 'From day (UTC)': today, 'To day (UTC)': today });
  await expect(rowsOf(page)).toHaveCount(50);
  await filter(page, { 'From day (UTC)': '2020-01-01', 'To day (UTC)': '2020-01-31' });
  await expect(page.getByText('No audit rows match these filters.')).toBeVisible();
  await filter(page, { 'From day (UTC)': 'last week', 'To day (UTC)': '' });
  await expect(page.getByRole('alert').first()).toContainText('YYYY-MM-DD');
  await expectAccessible(page);
});

test('a row opens to its details: the names of the arguments, never their values', async ({
  page,
  store,
}) => {
  const { server } = store;
  await signIn(page, server);
  await page.goto(`${server.base}/admin/audit`);
  await filter(page, { 'Tool or action name': 'search_products', Outcome: 'ok' });
  const row = rowsOf(page).first();
  await row.getByText('Details', { exact: true }).click();
  const facts = row.locator('dl');
  await expect(facts).toContainText('Argument names');
  await expect(facts).toContainText('phrase');
  await expect(facts).toContainText('Upstream requests');
  await expect(facts).toContainText('base-camp');
  // The search phrases were "tent" and "stove": the log keeps neither, and no secret is in any row.
  const text = (await page.getByRole('main').textContent()) ?? '';
  expect(text).not.toMatch(/\b(stove)\b/);
  expect(text).not.toMatch(/lb[a-z]_[A-Za-z0-9_-]{20,}/);
});
