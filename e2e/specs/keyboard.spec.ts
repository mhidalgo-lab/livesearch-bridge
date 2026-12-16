// SPDX-License-Identifier: Apache-2.0
// Keyboard use: a person who never touches the mouse can skip to the content, reach the navigation, and sign in and out.
import { expect, test } from '../fixtures.ts';
import { PROVIDER_LABEL } from '../server.ts';

test('sign in and out with the keyboard only; the focus is always visible', async ({ page, server }) => {
  await page.goto(`${server.base}/auth/login`);
  await page.keyboard.press('Tab');
  // The first stop is the skip link, then the page's own controls.
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  let guard = 0;
  while (
    guard++ < 10 &&
    !(await page
      .getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` })
      .evaluate((e) => e === document.activeElement))
  ) {
    await page.keyboard.press('Tab');
  }
  const focused = page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` });
  await expect(focused).toBeFocused();
  // A visible focus indicator: an outline or a ring, not `none`.
  const outline = await focused.evaluate((e) => {
    const s = getComputedStyle(e);
    return { style: s.outlineStyle, width: s.outlineWidth, shadow: s.boxShadow };
  });
  expect(outline.style !== 'none' || outline.shadow !== 'none').toBe(true);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${server.base}/admin`);

  // The skip link moves the focus into the main landmark.
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main$/);

  // Every navigation link can be reached with Tab, in order.
  const nav = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
  const count = await nav.count();
  expect(count).toBeGreaterThan(2);
  await nav.first().focus();
  for (let i = 1; i < count; i++) {
    await page.keyboard.press('Tab');
    await expect(nav.nth(i)).toBeFocused();
  }

  // Sign out from the account page without the mouse.
  await page.goto(`${server.base}/admin/account`);
  await page.getByRole('contentinfo').getByRole('button', { name: 'Sign out' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/signed_out/);
});
