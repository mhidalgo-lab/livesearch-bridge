// SPDX-License-Identifier: Apache-2.0
// Cross-site requests and response headers. The CSRF rules (token, Origin, Sec-Fetch-Site) are in ADR-0017; the headers
// of every page are also checked by `visit` in all the other specs.
import { request } from 'node:http';
import { expect, test } from '../fixtures.ts';
import { expectSecurityHeaders, signIn, visit } from '../helpers.ts';
import { startEvil } from '../server.ts';

test('a form on another site cannot sign the person out or sign them in', async ({ page, server }) => {
  await signIn(page, server);
  const evil = await startEvil();
  try {
    // The attacker's page posts to the panel the moment it opens: the browser sends the request cross-site.
    evil.html = `<!doctype html><title>prize</title>
      <form id="f" method="post" action="${server.base}/auth/logout"><input name="everywhere" value="1"></form>
      <form id="g" method="post" action="${server.base}/auth/token"><input name="token" value="${server.adminToken}"></form>
      <script>document.getElementById('f').submit()</script>`;
    await page.goto(evil.crossSite);
    await page.waitForLoadState('load');
    // Whatever it saw, the session is still alive.
    await page.goto(`${server.base}/admin`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview');
  } finally {
    await evil.close();
  }
});

test('a post with the right session but a foreign Origin, no token, or the wrong type is refused', async ({
  page,
  server,
}) => {
  await signIn(page, server);
  const attempts = [
    { headers: { origin: 'http://127.0.0.1:1' }, form: { everywhere: '1', _csrf: 'x' } },
    {
      headers: { origin: server.base, 'sec-fetch-site': 'cross-site' },
      form: { everywhere: '1', _csrf: 'x' },
    },
    { headers: { origin: server.base }, form: { everywhere: '1' } },
    { headers: { origin: server.base }, form: { everywhere: '1', _csrf: 'not-the-token' } },
  ];
  for (const a of attempts) {
    const res = await page.request.post(`${server.base}/auth/logout`, { ...a, maxRedirects: 0 });
    expect(res.status(), JSON.stringify(a.headers)).toBe(403);
  }
  const json = await page.request.post(`${server.base}/auth/logout`, {
    headers: { origin: server.base },
    data: { everywhere: true },
    maxRedirects: 0,
  });
  expect(json.status()).toBe(403);
  await page.goto(`${server.base}/admin`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview');
});

test('every page, the 404 page and the assets carry the security headers', async ({ page, server }) => {
  await visit(page, server, '/auth/login');
  await visit(page, server, '/auth/setup');
  await visit(page, server, '/auth/login/unknown-provider', 404);
  await signIn(page, server);
  await visit(page, server, '/admin');
  await visit(page, server, '/admin/account');
  await visit(page, server, '/admin/this-page-does-not-exist', 404);
  // Assets are public and cacheable, but still not sniffable and from our origin.
  const asset = await page.request.get(
    `${server.base}${await page.locator('link[rel=stylesheet]').first().getAttribute('href')}`,
  );
  expect(asset.status()).toBe(200);
  expect(asset.headers()['x-content-type-options']).toBe('nosniff');
  // And a document request answers with the CSP too when it is not HTML at all.
  const missing = await page.request.get(`${server.base}/auth/nope`);
  expectSecurityHeaders(
    { headers: () => missing.headers(), url: () => missing.url() } as never,
    missing.url(),
  );
});

test('the server does not answer to a foreign Host header', async ({ server }) => {
  // `fetch` cannot set Host: use a raw request.
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: Number(new URL(server.base).port),
        path: '/admin',
        headers: { host: 'evil.example' },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
  expect(status).toBe(403);
});
