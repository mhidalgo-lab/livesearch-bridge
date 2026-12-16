// SPDX-License-Identifier: Apache-2.0
// The real panel (`@livesearch-bridge/admin-ui`) mounted by `createApp` behind the session middleware (ADR-0017):
// loaded on first use, rendered with the panel CSP, assets served without a session, `/admin/v1` never shadowed.

import { afterEach, describe, expect, it } from 'vitest';
import { ASSETS } from '../../admin-ui/src/assets.ts';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import { type Harness, HOST, makeHarness, noAudit } from './harness.ts';

const ORIGIN = `http://${HOST}`;

let harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});

async function signedIn(): Promise<{ h: Harness; cookie: string }> {
  const gh = new FakeGitHub();
  const h = await makeHarness({
    admin: true,
    identityEnv: {
      LB_PUBLIC_URL: ORIGIN,
      LB_GITHUB_CLIENT_ID: 'gh-client-id',
      LB_GITHUB_CLIENT_SECRET: gh.clientSecret,
    },
    identityFetch: gh.fetch,
  });
  harnesses.push(h);
  const now = h.clock.now();
  await h.storage.createUser(
    {
      id: 'owner',
      email: 'ann@example.test',
      name: 'Ann <b>',
      role: 'owner',
      disabledAt: null,
      createdAt: now,
    },
    noAudit(),
  );
  await h.storage.bindIdentity(
    { id: 'idn1', userId: 'owner', provider: 'github', subject: '4242', createdAt: now },
    noAudit(),
  );
  const jar = new Map<string, string>();
  const go = async (path: string): Promise<Response> => {
    const res = await h.request(path, {
      headers: jar.size === 0 ? {} : { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const eq = pair.indexOf('=');
      jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  };
  const start = await go('/auth/login/github?next=%2Fadmin');
  const { code, state } = gh.authorize(new URL(start.headers.get('location') as string));
  const done = await go(`/auth/callback/github?code=${code}&state=${state}`);
  expect(done.status).toBe(303);
  return { h, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
}

describe('the mounted admin panel', () => {
  it('renders the overview and account pages with the panel CSP and escapes stored text', async () => {
    const { h, cookie } = await signedIn();
    for (const path of ['/admin', '/admin/account']) {
      const res = await h.request(path, { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/text\/html/);
      expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(res.headers.get('cache-control')).toContain('no-store');
      const html = await res.text();
      expect(html).not.toContain('Ann <b>');
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    }
  });

  it('renders the sign-in page with the panel pages', async () => {
    const { h } = await signedIn();
    const res = await h.request('/auth/login');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(ASSETS.css.file);
  });

  it('serves assets without a session and answers unknown API paths as the API', async () => {
    const { h } = await signedIn();
    const css = await h.request(`/admin/assets/${ASSETS.css.file}`);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toMatch(/text\/css/);
    expect(css.headers.get('cache-control')).toMatch(/immutable/);
    expect(css.headers.get('cache-control')).not.toContain('no-store');
    const api = await h.request('/admin/v1/nope', { headers: { authorization: 'Bearer lbt_x_y' } });
    expect(api.status).toBe(401);
    const unknown = await h.request('/admin/nope');
    expect(unknown.status).toBe(303);
  });
});
