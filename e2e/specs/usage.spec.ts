// SPDX-License-Identifier: Apache-2.0
// /admin/usage: calls and upstream requests per workspace and day next to the daily quota, and the calls per tool. Reads
// the populated `store` server (e2e/seed.ts): 55 calls in `base-camp` today (52 whoami, 3 search_products, 1 get_facets
// among them one refused), none in `trail-guides`.
import { expect, test } from '../fixtures.ts';
import { expectAccessible, expectNoHorizontalScroll, signIn, visit } from '../helpers.ts';

test('today: calls and upstream requests of each workspace against its daily quota', async ({
  page,
  store,
}) => {
  const { server } = store;
  await signIn(page, server);
  await visit(page, server, '/admin/usage');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Usage');
  const today = new Date().toISOString().slice(0, 10);
  const table = page.getByRole('table', { name: `Today, ${today}` });
  const camp = table.getByRole('row', { name: /base-camp/ });
  await expect(camp.locator('td').nth(1)).toHaveText(/^\d+$/);
  const calls = Number(await camp.locator('td').nth(1).textContent());
  expect(calls).toBeGreaterThanOrEqual(55);
  // A quota of 500 shows a meter and "N of 500 (P%)"; the other workspace has none.
  await expect(camp.getByRole('meter', { name: 'Share of the daily quota' })).toBeVisible();
  await expect(camp).toContainText(/of 500 \(\d+%\)/);
  await expect(table.getByRole('row', { name: /trail-guides/ })).toContainText('no daily quota');
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
});

test('per day and per tool: the totals match what was called', async ({ page, store }) => {
  const { server } = store;
  await signIn(page, server);
  await page.goto(`${server.base}/admin/usage`);
  const today = new Date().toISOString().slice(0, 10);

  const days = page.getByRole('table', { name: 'Calls and upstream requests per day' });
  const todayRow = days.getByRole('row', { name: new RegExp(`${today}.*base-camp`) });
  await expect(todayRow).toBeVisible();
  await expect(page.getByRole('region', { name: 'Per day', exact: true })).toContainText(
    /In these 30 days: \d+ calls and \d+ upstream requests/,
  );

  const tools = page.getByRole('table', { name: 'Calls and upstream requests per tool, whole range' });
  const calls = async (tool: string): Promise<number> =>
    Number(
      await tools
        .getByRole('row', { name: new RegExp(`^${tool}\\b`) })
        .locator('td')
        .nth(1)
        .textContent(),
    );
  expect(await calls('whoami')).toBe(52);
  expect(await calls('search_products')).toBe(3);
  expect(await calls('get_facets')).toBe(1);
  // The most called tool comes first.
  expect((await tools.locator('tbody tr').first().locator('td').first().textContent()) ?? '').toBe('whoami');

  // Per tool and day sits in a disclosure.
  await page.getByText('Per tool and day', { exact: true }).click();
  await expect(
    page.getByRole('table', { name: 'Calls and upstream requests per tool and day' }),
  ).toContainText(today);
});

test('choose one workspace: its rows only, and the workspace column goes away', async ({ page, store }) => {
  const { server } = store;
  await signIn(page, server);
  await page.goto(`${server.base}/admin/usage`);
  await page.getByLabel('Workspace', { exact: true }).selectOption({ label: 'base-camp' });
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(page).toHaveURL(/workspace=/);
  const days = page.getByRole('table', { name: 'Calls and upstream requests per day' });
  await expect(days.getByRole('columnheader', { name: 'Workspace' })).toHaveCount(0);
  await expect(days.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('table', { name: /^Today/ }).locator('tbody tr')).toHaveCount(1);

  await page.getByLabel('Workspace', { exact: true }).selectOption({ label: 'trail-guides' });
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(page.getByRole('cell', { name: 'No calls in this range.', exact: true })).toBeVisible();
  await expect(page.getByText(/No tool calls in this range\. Per-tool counts/)).toBeVisible();

  // A workspace id that does not exist falls back to all of them instead of failing.
  await page.goto(`${server.base}/admin/usage?workspace=nope`);
  await expect(page.getByRole('table', { name: /^Today/ }).locator('tbody tr')).toHaveCount(3);
  await expectAccessible(page);
});
