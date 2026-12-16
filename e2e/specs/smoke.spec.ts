// SPDX-License-Identifier: Apache-2.0
// The one spec that also runs in Firefox and WebKit (`LB_E2E_BROWSERS=all`): the sign-in page, the real redirect flow
// and the panel's start page.
import { expect, test } from '../fixtures.ts';
import { signIn } from '../helpers.ts';
import { PROVIDER_LABEL } from '../server.ts';

test('the sign-in page loads, the redirect flow signs the owner in, the panel opens', async ({
  page,
  server,
}) => {
  await page.goto(`${server.base}/auth/login`);
  await expect(page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` })).toBeVisible();
  await signIn(page, server);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview');
});
