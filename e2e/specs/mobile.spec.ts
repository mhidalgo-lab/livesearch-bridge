// SPDX-License-Identifier: Apache-2.0
// A 360 px phone: no page of the panel scrolls sideways. The pages are the ones the navigation links to, so a screen
// added later is covered by adding its entry to the navigation (a page that is not built yet is the 404 page, which
// must fit too).
import { expect, test } from '../fixtures.ts';
import { expectNoHorizontalScroll, expectSecurityHeaders, navLinks, signIn, visit } from '../helpers.ts';

test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

test('sign-in pages and every page of the navigation fit 360 px', async ({ page, server }) => {
  await visit(page, server, '/auth/login');
  await visit(page, server, '/auth/setup');
  await signIn(page, server);
  const links = await navLinks(page);
  expect(links.map((l) => l.href)).toContain('/admin/account');
  for (const link of links) {
    const response = await page.goto(`${server.base}${link.href}`);
    expect(response?.status(), link.href).toBeLessThan(500);
    if (response) expectSecurityHeaders(response);
    await expectNoHorizontalScroll(page);
    await expect(page.getByRole('main')).toBeVisible();
  }
  await visit(page, server, '/admin/account');
});

test('long text in a name does not push the page wider than the screen', async ({ page, server }) => {
  await signIn(page, server);
  await page.goto(`${server.base}/admin/account`);
  await page.getByRole('main').evaluate((m) => {
    const p = document.createElement('p');
    p.textContent = `x${'unbroken'.repeat(30)}`;
    m.append(p);
  });
  await expectNoHorizontalScroll(page);
});
