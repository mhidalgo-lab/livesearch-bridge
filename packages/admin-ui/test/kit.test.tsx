// SPDX-License-Identifier: Apache-2.0
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  adminPath,
  createUiKit,
  cursorHref,
  formErrors,
  needsReauth,
  pagerLinks,
  readCursor,
  reauthHref,
} from '../src/kit.ts';
import { fakeDeps, HOSTILE, panelFor } from './fake-deps.ts';

const post = (body: string, init: RequestInit = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body,
  ...init,
});

function appWith(fake = fakeDeps('owner')) {
  const kit = createUiKit(fake.deps);
  const app = new Hono();
  app.post(
    '/f',
    kit.form('admin', async (c, form) => {
      const result = await kit.api(
        c,
        'POST',
        adminPath`/admin/v1/things/${form.fields.get('id') ?? 'x'}`,
        { a: 1 },
        form,
      );
      if (result.status !== 200) return kit.fail(c, result, '/admin/things');
      return kit.redirect('/admin/things', 'saved');
    }),
  );
  app.get(
    '/p',
    kit.page('owner', (_c, page) => page.html((<p>x</p>) as never)),
  );
  return { app, fake, kit };
}

describe('forms', () => {
  it('reads the fields, drops _csrf and calls the API as the person', async () => {
    const { app, fake } = appWith();
    const res = await app.request('/f', post('_csrf=csrf-token-1&id=t_1'));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/things');
    expect(res.headers.get('set-cookie')).toContain('__Host-lb_flash=saved');
    expect(fake.calls).toEqual([{ method: 'POST', path: '/admin/v1/things/t_1', body: { a: 1 } }]);
  });

  it('refuses a missing, wrong, repeated or empty token without calling anything', async () => {
    const { app, fake } = appWith();
    for (const body of [
      'id=1',
      '_csrf=wrong&id=1',
      '_csrf=csrf-token-1&_csrf=csrf-token-1',
      '_csrf=',
      '_csrf=csrf-token-1x',
    ]) {
      expect((await app.request('/f', post(body))).status, body).toBe(403);
    }
    expect(fake.calls).toEqual([]);
  });

  it('refuses other content types, oversized bodies and lower roles', async () => {
    const { app, fake } = appWith();
    expect(
      (
        await app.request('/f', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(415);
    expect((await app.request('/f', post(`_csrf=csrf-token-1&pad=${'a'.repeat(40_000)}`))).status).toBe(413);
    fake.panel = panelFor('member');
    expect((await app.request('/f', post('_csrf=csrf-token-1'))).status).toBe(403);
    expect(fake.calls).toEqual([]);
  });

  it('a signed-out post goes to sign-in, never to the handler', async () => {
    const { app, fake } = appWith(fakeDeps(null));
    const res = await app.request('/f', post('_csrf=x'));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?next=%2Fadmin');
    expect(fake.calls).toEqual([]);
  });

  it('a form value cannot add path segments to an API path', async () => {
    const { app, fake } = appWith();
    await app.request('/f', post(`_csrf=csrf-token-1&id=${encodeURIComponent('../users?x=1#')}`));
    expect(fake.calls[0]?.path).toBe('/admin/v1/things/..%2Fusers%3Fx%3D1%23');
    const bad = await app.request('/f', post('_csrf=csrf-token-1&id=..'));
    expect(bad.status).toBe(500);
  });

  it('an API change needs a form the kit verified', async () => {
    const { kit, fake } = appWith();
    await expect(kit.api({} as never, 'POST', '/admin/v1/x', {})).rejects.toThrow(TypeError);
    await expect(
      kit.api({} as never, 'DELETE', '/admin/v1/x', undefined, {
        panel: panelFor('owner'),
        fields: new URLSearchParams(),
      }),
    ).rejects.toThrow(TypeError);
    await expect(kit.api({} as never, 'GET', '/other', undefined)).rejects.toThrow(TypeError);
    await expect(kit.api({} as never, 'GET', '/admin/v1/../x', undefined)).rejects.toThrow(TypeError);
    await expect(kit.api({} as never, 'GET', '/admin/v1/users')).resolves.toEqual({ status: 200, body: {} });
  });
});

describe('failures from the API', () => {
  it('LB_ADMIN_REAUTH_REQUIRED becomes a redirect to /auth/reauth with the page to come back to', async () => {
    const { app, fake } = appWith();
    fake.answer = {
      status: 403,
      body: { error: { code: 'LB_ADMIN_REAUTH_REQUIRED', message: 'Sign in again.' } },
    };
    const res = await app.request('/f', post('_csrf=csrf-token-1&id=1'));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/reauth?next=%2Fadmin%2Fthings');
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('maps statuses to fixed flash codes and never shows the API text', async () => {
    const { app, fake } = appWith();
    const expected: Record<number, string> = {
      400: 'invalid',
      403: 'not_allowed',
      404: 'not_found',
      409: 'conflict',
      429: 'rate_limited',
      503: 'unavailable',
      500: 'failed',
    };
    for (const [status, code] of Object.entries(expected)) {
      fake.answer = {
        status: Number(status),
        body: { error: { code: 'LB_ADMIN_FORBIDDEN', message: HOSTILE } },
      };
      const res = await app.request('/f', post('_csrf=csrf-token-1&id=1'));
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('/admin/things');
      expect(res.headers.get('set-cookie'), status).toContain(`lb_flash=${code};`);
      expect(res.headers.get('set-cookie')).not.toContain('script');
    }
  });

  it('a lost session goes to sign-in', async () => {
    const { app, fake } = appWith();
    fake.answer = { status: 401, body: { error: { code: 'LB_ADMIN_UNAUTHENTICATED', message: 'x' } } };
    const res = await app.request('/f', post('_csrf=csrf-token-1&id=1'));
    expect(res.headers.get('location')).toBe('/auth/login?next=%2Fadmin');
  });

  it('needsReauth looks at the status and the code only', () => {
    expect(needsReauth({ status: 403, body: { error: { code: 'LB_ADMIN_REAUTH_REQUIRED' } } })).toBe(true);
    expect(needsReauth({ status: 403, body: { error: { code: 'LB_ADMIN_FORBIDDEN' } } })).toBe(false);
    expect(needsReauth({ status: 403, body: { error: { code: 'reauth_required' } } })).toBe(false);
    expect(needsReauth({ status: 200, body: { error: { code: 'reauth_required' } } })).toBe(false);
    expect(needsReauth({ status: 403, body: null })).toBe(false);
    expect(reauthHref('/admin/users?cursor=a')).toBe('/auth/reauth?next=%2Fadmin%2Fusers%3Fcursor%3Da');
    expect(() => reauthHref('https://evil.test')).toThrow(TypeError);
  });

  it('page guards: lower role gets the 403 page', async () => {
    const { app, fake } = appWith();
    fake.panel = panelFor('admin');
    expect((await app.request('/p')).status).toBe(403);
  });
});

describe('formErrors', () => {
  it('splits a validation message into field errors', () => {
    const r = formErrors({
      error: {
        code: 'LB_INPUT_INVALID',
        message: 'Invalid body: name: Too small; email: Invalid email (and 2 more).',
      },
    });
    expect(r?.fields).toEqual({ name: 'Too small', email: 'Invalid email' });
    expect(r?.message).toContain('Too small');
  });

  it('keys a nested path by its first and its last segment', () => {
    const r = formErrors({
      error: {
        code: 'LB_INPUT_INVALID',
        message: 'Invalid body: config.environmentId: Too small; name: Bad.',
      },
    });
    expect(r?.fields).toEqual({ config: 'Too small', environmentId: 'Too small', name: 'Bad' });
  });

  it('keeps unstructured messages as the summary only', () => {
    const r = formErrors({
      error: { code: 'LB_ADMIN_CONFLICT', message: 'The change conflicts with existing data.' },
    });
    expect(r).toEqual({ message: 'The change conflicts with existing data.', fields: {} });
  });

  it('is null for anything that is not an error body', () => {
    for (const body of [
      null,
      undefined,
      {},
      { error: null },
      { error: { code: 'x' } },
      { error: { message: 3 } },
      { error: { message: '  ' } },
      'text',
    ]) {
      expect(formErrors(body)).toBeNull();
    }
  });

  it('caps the length, strips control characters and cannot pollute prototypes', () => {
    const r = formErrors({
      error: { message: `Invalid body: __proto__: x; constructor: y; ${'a'.repeat(1000)}\u0000\n` },
    });
    expect(r?.message.length).toBeLessThanOrEqual(300);
    expect([...(r?.message ?? '')].some((ch) => ch.charCodeAt(0) < 32)).toBe(false);
    expect(Object.getPrototypeOf(r?.fields)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});

describe('paging links', () => {
  it('encodes the cursor and the other parameters', () => {
    const cursor = 'eyJpZCI6IjEifQ==/+?&#" <script>';
    const link = cursorHref('/admin/users', cursor, { q: 'a&b=c', role: undefined, empty: '' });
    expect(link).toBe(`/admin/users?q=a%26b%3Dc&cursor=${encodeURIComponent(cursor).replace(/%20/g, '+')}`);
    const url = new URL(link ?? '', 'https://h.test');
    expect(url.searchParams.get('cursor')).toBe(cursor);
    expect([...url.searchParams.keys()]).toEqual(['q', 'cursor']);
    expect(link).not.toMatch(/[<>"' ]/);
  });

  it('names the cursor of each list when a page shows several', () => {
    expect(pagerLinks('/admin/users/u1', { next: 'n', prev: 'p' }, { scursor: 's' }, 'gcursor')).toEqual({
      prev: '/admin/users/u1?scursor=s&gcursor=p',
      next: '/admin/users/u1?scursor=s&gcursor=n',
    });
  });

  it('gives no link without a cursor', () => {
    expect(cursorHref('/admin/users', null)).toBeNull();
    expect(cursorHref('/admin/users', undefined)).toBeNull();
    expect(cursorHref('/admin/users', '')).toBeNull();
    expect(pagerLinks('/admin/audit', { next: 'n1', prev: null })).toEqual({
      prev: null,
      next: '/admin/audit?cursor=n1',
    });
    expect(pagerLinks('/admin/audit', { next: 'n', prev: 'p' }, { tool: 't' })).toEqual({
      prev: '/admin/audit?tool=t&cursor=p',
      next: '/admin/audit?tool=t&cursor=n',
    });
  });

  it('refuses a base path that is not local', () => {
    expect(() => cursorHref('https://evil.test/x', 'c')).toThrow(TypeError);
    expect(() => cursorHref('javascript:alert(1)', 'c')).toThrow(TypeError);
  });

  it('reads only well-formed opaque cursors from the query', async () => {
    const app = new Hono();
    app.get('/x', (c) => c.json({ cursor: readCursor(c) }));
    const read = async (q: string) =>
      ((await (await app.request(`/x${q}`)).json()) as { cursor: string | null }).cursor;
    expect(await read('?cursor=abc_DEF-123.~')).toBe('abc_DEF-123.~');
    expect(await read('')).toBeNull();
    expect(await read(`?cursor=${encodeURIComponent('"><script>')}`)).toBeNull();
    expect(await read(`?cursor=${'a'.repeat(513)}`)).toBeNull();
    expect(await read('?cursor=')).toBeNull();
  });
});

describe('features', () => {
  it('tells pages and forms whether OAuth is on, from the deps only', async () => {
    for (const oauth of [true, false, undefined]) {
      const fake = fakeDeps('member');
      const kit = createUiKit({ ...fake.deps, ...(oauth === undefined ? {} : { oauth }) });
      const seen: Array<boolean | undefined> = [];
      const app = new Hono();
      app.get(
        '/p',
        kit.page('member', (_c, page) => {
          seen.push(page.panel.oauth);
          return page.html((<p>x</p>) as never);
        }),
      );
      app.post(
        '/f',
        kit.form('member', (_c, form) => {
          seen.push(form.panel.oauth);
          return kit.redirect('/admin');
        }),
      );
      // A host that sets the flag itself does not decide it.
      fake.panel = { ...panelFor('member'), oauth: !oauth };
      await app.request('/p');
      await app.request('/f', post('_csrf=csrf-token-1'));
      expect(seen).toEqual([oauth === true, oauth === true]);
    }
  });
});
