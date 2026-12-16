// SPDX-License-Identifier: Apache-2.0
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createAdminUi } from '../src/app.ts';
import { ASSETS } from '../src/assets.ts';
import { authPages } from '../src/auth-pages.tsx';
import { clearFlashCookie, flashCookie } from '../src/flash.ts';
import { errorPage } from '../src/pages.tsx';
import { fakeDeps, HOSTILE, panelFor } from './fake-deps.ts';
import { pageProblems } from './scan.ts';

const mounted = (fake = fakeDeps('owner')) => {
  const app = new Hono();
  app.route('/admin', createAdminUi(fake.deps));
  return { app, fake };
};

describe('the scanner itself', () => {
  it('finds what it is meant to find', () => {
    const bad =
      '<html><script>x()</script><p style="a:b" onclick="x()"><a href="javascript:x()">a</a><img src="https://x.test/a.png"/><style>a{}</style></p></html>';
    const found = pageProblems(bad).join('\n');
    for (const what of [
      'inline or foreign script',
      'style attribute',
      'inline event handler',
      'javascript: URL',
      'absolute URL',
      '<style> element',
    ])
      expect(found).toContain(what);
    expect(pageProblems('<html><p>&lt;script&gt;x&lt;/script&gt; onclick=1</p></html>')).toEqual([]);
  });
});

describe('signed-out requests', () => {
  it('are redirected to sign-in with the page they wanted', async () => {
    const { app } = mounted(fakeDeps(null));
    const res = await app.request('/admin/account?x=1');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?next=%2Fadmin%2Faccount%3Fx%3D1');
    const other = await app.request('/admin/nowhere');
    expect(other.status).toBe(303);
    expect(other.headers.get('location')).toBe('/auth/login?next=%2Fadmin%2Fnowhere');
  });

  it('never get a page, whatever the path', async () => {
    const { app } = mounted(fakeDeps(null));
    for (const path of ['/admin', '/admin/', '/admin/users', '/admin/%3Cscript%3E']) {
      const res = await app.request(path);
      expect(res.status, path).toBe(303);
      expect(await res.text(), path).toBe('');
    }
  });

  it('the next address is encoded, so it cannot add parameters', async () => {
    const { app } = mounted(fakeDeps(null));
    const res = await app.request('/admin/x?a=1&next=https://evil.test');
    const location = res.headers.get('location') ?? '';
    expect(new URL(location, 'https://h.test').searchParams.get('next')).toBe(
      '/admin/x?a=1&next=https://evil.test',
    );
    expect([...new URL(location, 'https://h.test').searchParams.keys()]).toEqual(['next']);
  });

  it('assets are public', async () => {
    const { app } = mounted(fakeDeps(null));
    const res = await app.request(`/admin/assets/${ASSETS.css.file}`);
    expect(res.status).toBe(200);
  });
});

describe('overview and account', () => {
  it('renders the overview with hostile names escaped', async () => {
    const { app } = mounted();
    const res = await app.request('/admin');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('Welcome, <strong>Ana &lt;script&gt;');
    expect(html).toContain('href="/admin/credentials"');
    expect(html).toContain('aria-current="page"');
  });

  it('members get their own cards only', async () => {
    const fake = fakeDeps('member');
    const { app } = mounted(fake);
    const html = await (await app.request('/admin')).text();
    expect(html).not.toContain('/admin/credentials');
    expect(html).not.toContain('/admin/users');
    expect(html).toContain('href="/admin/me"');
    expect(html).toContain('href="/admin/connect"');
  });

  it('the account page shows the person, the sign-in time and a sign-out form with the everywhere box', async () => {
    const { app } = mounted();
    const html = await (await app.request('/admin/account')).text();
    expect(html).toContain('ana@example.test');
    expect(html).toContain('owner');
    expect(html).toContain('2026-01-02 03:04 UTC');
    expect(html).toContain('action="/auth/logout"');
    expect(html).toContain('name="everywhere"');
    expect(html).toContain('name="_csrf" value="csrf-token-1"');
  });

  it('a person without an email is shown without one', async () => {
    const fake = fakeDeps('admin');
    fake.panel = panelFor('admin', { email: null });
    const html = await (await mounted(fake).app.request('/admin/account')).text();
    expect(html).toContain('not set');
  });
});

describe('not found and errors', () => {
  it('a signed-in unknown path is a 404 page with the request id and the nav', async () => {
    const { app } = mounted();
    const res = await app.request('/admin/nope/at/all');
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('Page not found');
    expect(html).toContain('<code>req_1</code>');
    expect(html).toContain('aria-label="Main"');
  });

  it('an error page shows fixed text and the request id, not what failed', () => {
    const res = errorPage(500, `rid-${HOSTILE}`);
    return res.text().then((html) => {
      expect(res.status).toBe(500);
      expect(html).toContain('Something went wrong');
      expect(html).not.toContain('<script>alert');
      expect(pageProblems(html)).toEqual([]);
    });
  });

  it('an unexpected exception becomes the error page without its message', async () => {
    const fake = fakeDeps('owner');
    let calls = 0;
    const deps = {
      ...fake.deps,
      panel: () => {
        calls++;
        if (calls === 1) throw new Error('secret detail: hunter2');
        return fake.panel;
      },
    };
    const app = new Hono();
    app.route('/admin', createAdminUi(deps));
    const res = await app.request('/admin');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('hunter2');
  });
});

describe('flash messages', () => {
  const secureFlash = flashCookie('saved', true);

  it('shows a known code once and clears the cookie', async () => {
    const { app } = mounted();
    const res = await app.request('/admin/account', { headers: { cookie: '__Host-lb_flash=saved' } });
    expect(await res.text()).toContain('Saved.');
    expect(res.headers.get('set-cookie')).toBe(clearFlashCookie(true));
  });

  it('never shows text a request supplied', async () => {
    const { app } = mounted();
    for (const value of [HOSTILE, 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
      const res = await app.request('/admin/account', {
        headers: { cookie: `__Host-lb_flash=${encodeURIComponent(value)}` },
      });
      const html = await res.text();
      expect(html).not.toContain('role="status"');
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain('<script>alert');
      expect(res.headers.get('set-cookie')).toBe(clearFlashCookie(true));
    }
  });

  it('a cookie named twice shows nothing; a plain-http deployment uses the plain name', async () => {
    const { app } = mounted();
    const twice = await app.request('/admin/account', {
      headers: { cookie: '__Host-lb_flash=saved; __Host-lb_flash=deleted' },
    });
    expect(await twice.text()).not.toContain('flash-success');
    const http = mounted(fakeDeps('owner', 'http://localhost:8787')).app;
    const res = await http.request('/admin/account', { headers: { cookie: 'lb_flash=saved' } });
    expect(await res.text()).toContain('Saved.');
  });

  it('is set as a short-lived, HttpOnly, Lax, Secure cookie carrying a code only', () => {
    expect(secureFlash).toBe('__Host-lb_flash=saved; Path=/; Max-Age=60; HttpOnly; SameSite=Lax; Secure');
    expect(flashCookie('failed', false)).toBe('lb_flash=failed; Path=/; Max-Age=60; HttpOnly; SameSite=Lax');
  });

  it('a page without a flash cookie sets no cookie', async () => {
    const { app } = mounted();
    expect((await app.request('/admin')).headers.get('set-cookie')).toBeNull();
  });
});

describe('every page', () => {
  it('has no inline script, no style, no event handler, no third-party asset and no javascript: link', async () => {
    const pages: string[] = [];
    for (const role of ['owner', 'admin', 'member'] as const) {
      const { app } = mounted(fakeDeps(role));
      for (const path of ['/admin', '/admin/account', '/admin/missing']) {
        pages.push(await (await app.request(path, { headers: { cookie: '__Host-lb_flash=saved' } })).text());
      }
    }
    pages.push(
      authPages.signIn({
        requestId: 'r',
        providers: [
          { id: 'google', label: 'Google', kind: 'redirect' },
          { id: 'cf', label: 'Access', kind: 'header' },
        ],
        next: '/admin',
        tokenSignIn: true,
        formToken: 'f',
        notice: 'expired',
      }),
      authPages.setup({
        requestId: 'r',
        providers: [{ id: 'google', label: 'Google', kind: 'redirect' }],
        formToken: 'f',
      }),
      authPages.reauth({
        requestId: 'r',
        provider: { id: 'google', label: 'Google', kind: 'redirect' },
        next: '/admin',
        formToken: 'f',
        tokenSignIn: false,
      }),
      authPages.error({ requestId: 'r', status: 429, title: 'Slow down' }),
    );
    expect(pages.length).toBe(13);
    for (const html of pages) expect(pageProblems(html)).toEqual([]);
  });
});

describe('assets', () => {
  it('serves the stylesheet and the script with immutable caching and their type', async () => {
    const { app } = mounted();
    for (const [asset, type] of [
      [ASSETS.css, 'text/css; charset=utf-8'],
      [ASSETS.js, 'text/javascript; charset=utf-8'],
    ] as const) {
      const res = await app.request(`/admin/assets/${asset.file}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await res.text()).toBe(asset.body);
    }
  });

  it('answers 404 for any other name, including unhashed and traversal', async () => {
    const { app } = mounted();
    for (const name of [
      'admin.css',
      'admin.js',
      '..%2F..%2Fetc%2Fpasswd',
      'admin.0000000000000000.css',
      '%00',
    ]) {
      const res = await app.request(`/admin/assets/${name}`);
      expect(res.status, name).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('the script is progressive enhancement only: no inline sinks, and the two features', () => {
    expect(ASSETS.js.body).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/,
    );
    expect(ASSETS.js.body).toContain('data-copy');
    expect(ASSETS.js.body).toContain('data-confirm');
  });

  it('the stylesheet has light and dark schemes, a focus style and a phone-friendly layout', () => {
    expect(ASSETS.css.body).toContain('prefers-color-scheme: dark');
    expect(ASSETS.css.body).toContain(':focus-visible');
    expect(ASSETS.css.body).toContain('overflow-x: auto');
    expect(ASSETS.css.body).not.toMatch(/@import|url\(\s*['"]?(https?:)?\/\//);
  });
});
