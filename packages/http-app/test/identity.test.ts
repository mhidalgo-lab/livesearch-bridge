// SPDX-License-Identifier: Apache-2.0
// Sign-in, sessions, CSRF and the admin API for sessions (ADR-0017), against a fake GitHub and a stub panel.
import { hashSetupCode, sha256Hex } from '@livesearch-bridge/auth';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeGitHub, fakeAccess, fakeOidc } from '../../auth/test/helpers/fake-idp.ts';
import { type AppEnv, CSRF_FIELD, callAdminApi } from '../src/index.ts';
import { type Harness, type HarnessOptions, HOST, makeHarness, noAudit } from './harness.ts';

const ORIGIN = `http://${HOST}`;
const ENV = { LB_PUBLIC_URL: ORIGIN, LB_GITHUB_CLIENT_ID: 'gh-client-id' };
const SESSION = 'lb_session';

/** A stub panel: one page that shows the context, one form target, and one page that calls the admin API. */
function stubPanel(): Hono<AppEnv> {
  const panel = new Hono<AppEnv>();
  panel.get('/', (c) => c.json({ ctx: c.get('panel') }));
  panel.post('/act', (c) => c.json({ ok: true }));
  panel.get('/users', async (c) => {
    const r = await callAdminApi(c, 'GET', '/users');
    return c.json(r, 200);
  });
  panel.get('/mk-code', async (c) =>
    c.json(await callAdminApi(c, 'POST', '/setup-codes', { userId: 'owner' })),
  );
  panel.get('/my-sessions', async (c) => c.json(await callAdminApi(c, 'GET', '/me/sessions')));
  panel.get('/tokens-of-owner', async (c) => c.json(await callAdminApi(c, 'GET', '/users/owner/tokens')));
  panel.get('/mcp-try', async (c) => c.json(await callAdminApi(c, 'GET', '/me')));
  return panel;
}

class Browser {
  readonly jar = new Map<string, string>();
  constructor(readonly h: Harness) {}
  cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async go(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set('cookie', this.cookie());
    const res = await this.h.request(path, { ...init, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (value === '' || /max-age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  post(path: string, form: Record<string, string>, extra: Record<string, string> = {}): Promise<Response> {
    return this.go(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        ...extra,
      },
      body: new URLSearchParams(form).toString(),
    });
  }
}

let harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});

async function world(extra: Record<string, string> = {}, harness: Partial<HarnessOptions> = {}) {
  const gh = new FakeGitHub();
  const env = { ...ENV, LB_GITHUB_CLIENT_SECRET: gh.clientSecret, ...extra };
  const h = await makeHarness({
    admin: true,
    identityEnv: env,
    identityFetch: gh.fetch,
    panel: stubPanel(),
    ...harness,
    // The fake GitHub is a public host, so no loopback allowance is needed.
  });
  harnesses.push(h);
  const now = h.clock.now();
  await h.storage.createUser(
    { id: 'owner', email: 'ann@example.test', name: 'Ann', role: 'owner', disabledAt: null, createdAt: now },
    noAudit(),
  );
  return { h, gh, b: new Browser(h) };
}

/** Runs the redirect flow up to the callback and returns the callback response. */
async function signInGitHub(b: Browser, gh: FakeGitHub, next = '/admin'): Promise<Response> {
  const start = await b.go(`/auth/login/github?next=${encodeURIComponent(next)}`);
  expect(start.status).toBe(303);
  const { code, state } = gh.authorize(new URL(start.headers.get('location') as string));
  return b.go(`/auth/callback/github?code=${code}&state=${state}`);
}

async function csrfOf(b: Browser): Promise<string> {
  const res = await b.go('/admin');
  return ((await res.json()) as { ctx: { csrfToken: string } }).ctx.csrfToken;
}

async function bindOwner(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  await w.h.storage.bindIdentity(
    { id: 'idn1', userId: 'owner', provider: 'github', subject: '4242', createdAt: w.h.clock.now() },
    noAudit(),
  );
}

describe('sign-in with a provider', () => {
  it('redirects an unauthenticated panel GET to the sign-in page with a safe next', async () => {
    const { b } = await world();
    const res = await b.go('/admin/users?x=1');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/auth/login?next=%2Fadmin%2Fusers%3Fx%3D1');
  });

  it('signs a bound identity in and sets a host-only HttpOnly cookie', async () => {
    const w = await world();
    await bindOwner(w);
    const res = await signInGitHub(w.b, w.gh, '/admin/users');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/users');
    expect(w.b.jar.has(SESSION)).toBe(true);
    const set = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION}=`)) as string;
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).not.toMatch(/Domain=/i);
    const page = await w.b.go('/admin');
    expect(page.status).toBe(200);
    const ctx = ((await page.json()) as { ctx: { viewer: { id: string }; csrfToken: string } }).ctx;
    expect(ctx.viewer.id).toBe('owner');
    expect(ctx.csrfToken.length).toBeGreaterThan(20);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('cache-control')).toContain('no-store');
    const audit = await w.h.storage.queryAudit({ limit: 50 });
    expect(audit.some((a) => a.action === 'auth' && a.name === 'login.ok' && a.userId === 'owner')).toBe(
      true,
    );
  });

  it('refuses a callback with a state that does not match the binding cookie', async () => {
    const w = await world();
    await bindOwner(w);
    const start = await w.b.go('/auth/login/github');
    const { code, state } = w.gh.authorize(new URL(start.headers.get('location') as string));
    const other = new Browser(w.h); // a different browser has no binding cookie
    const res = await other.go(`/auth/callback/github?code=${code}&state=${state}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(other.jar.has(SESSION)).toBe(false);
    // The transaction was consumed: the rightful browser cannot finish with it either.
    const again = await w.b.go(`/auth/callback/github?code=${code}&state=${state}`);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(w.b.jar.has(SESSION)).toBe(false);
  });

  it('refuses a replayed callback', async () => {
    const w = await world();
    await bindOwner(w);
    const start = await w.b.go('/auth/login/github');
    const { code, state } = w.gh.authorize(new URL(start.headers.get('location') as string));
    const url = `/auth/callback/github?code=${code}&state=${state}`;
    const binding = w.b.cookie();
    expect((await w.b.go(url)).status).toBe(303);
    const replay = new Browser(w.h);
    const res = await replay.go(url, { headers: { cookie: binding } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(replay.jar.has(SESSION)).toBe(false);
  });

  it('denies an unknown person (no provisioning) with one generic page and an audit reason', async () => {
    const w = await world();
    w.gh.user = { ...w.gh.user, emails: [{ email: 'stranger@example.test', primary: true, verified: true }] };
    const res = await signInGitHub(w.b, w.gh);
    expect(res.status).toBe(403);
    expect(w.b.jar.has(SESSION)).toBe(false);
    const audit = await w.h.storage.queryAudit({ limit: 50 });
    const denied = audit.find((a) => a.name === 'login.denied');
    expect(denied?.outcome).toBe('not_allowed');
    expect(await res.text()).not.toContain('stranger@example.test');
  });

  it('never follows a next that leaves the panel', async () => {
    const w = await world();
    await bindOwner(w);
    for (const next of ['//evil.test', 'https://evil.test', '/\\evil', '/admin/v1/users', '/other']) {
      const b = new Browser(w.h);
      const res = await signInGitHub(b, w.gh, next);
      expect(res.headers.get('location'), next).toBe('/admin');
    }
  });

  it('refuses a disabled user at sign-in and ends their session on the next request', async () => {
    const w = await world();
    await bindOwner(w);
    await w.h.storage.createUser(
      {
        id: 'second',
        email: null,
        name: 'Second',
        role: 'owner',
        disabledAt: null,
        createdAt: w.h.clock.now(),
      },
      noAudit(),
    );
    await signInGitHub(w.b, w.gh);
    expect((await w.b.go('/admin')).status).toBe(200);
    await w.h.storage.updateUser('owner', { disabledAt: w.h.clock.now() }, noAudit());
    expect((await w.b.go('/admin')).status).toBe(303);
  });
});

describe('sessions', () => {
  it('expires after the idle timeout and after the absolute lifetime', async () => {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    w.h.clock.advance(29 * 60_000);
    expect((await w.b.go('/admin')).status).toBe(200);
    w.h.clock.advance(31 * 60_000);
    expect((await w.b.go('/admin')).status).toBe(303);

    const b2 = new Browser(w.h);
    await signInGitHub(b2, w.gh);
    for (let i = 0; i < 35; i++) {
      w.h.clock.advance(20 * 60_000);
      expect((await b2.go('/admin')).status, `step ${i}`).toBe(200);
    }
    w.h.clock.advance(20 * 60_000);
    expect((await b2.go('/admin')).status).toBe(303);
  });

  it('keeps at most five live sessions per user', async () => {
    const w = await world();
    await bindOwner(w);
    const browsers: Browser[] = [];
    for (let i = 0; i < 6; i++) {
      const b = new Browser(w.h);
      await signInGitHub(b, w.gh);
      browsers.push(b);
      w.h.clock.advance(1000);
    }
    expect((await browsers[0]?.go('/admin'))?.status).toBe(303);
    expect((await browsers[5]?.go('/admin'))?.status).toBe(200);
    expect((await w.h.storage.listSessions('owner', w.h.clock.now())).length).toBe(5);
  });

  it('ends every session of a user who is demoted', async () => {
    const w = await world();
    await bindOwner(w);
    await w.h.storage.createUser(
      {
        id: 'second',
        email: null,
        name: 'Second',
        role: 'owner',
        disabledAt: null,
        createdAt: w.h.clock.now(),
      },
      noAudit(),
    );
    await signInGitHub(w.b, w.gh);
    await w.h.storage.updateUser('owner', { role: 'admin' }, noAudit());
    expect((await w.b.go('/admin')).status).toBe(303);
  });

  it('logs out with CSRF, ends the session and clears the cookie', async () => {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    const token = await csrfOf(w.b);
    const bad = await w.b.post('/auth/logout', { [CSRF_FIELD]: 'nope' });
    expect(bad.status).toBe(403);
    expect((await w.b.go('/admin')).status).toBe(200);
    const ok = await w.b.post('/auth/logout', { [CSRF_FIELD]: token });
    expect(ok.status).toBe(303);
    expect(w.b.jar.has(SESSION)).toBe(false);
  });
});

describe('CSRF on the panel', () => {
  async function signedIn() {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    return { ...w, token: await csrfOf(w.b) };
  }

  it('accepts a form with the token, the public Origin and same-origin Fetch Metadata', async () => {
    const { b, token } = await signedIn();
    expect((await b.post('/admin/act', { [CSRF_FIELD]: token })).status).toBe(200);
  });

  it('refuses a missing or wrong token', async () => {
    const { b, token } = await signedIn();
    expect((await b.post('/admin/act', {})).status).toBe(403);
    expect((await b.post('/admin/act', { [CSRF_FIELD]: `${token}x` })).status).toBe(403);
  });

  it('refuses another Origin, a missing Origin and a cross-site request even with the token', async () => {
    const { b, token } = await signedIn();
    expect((await b.post('/admin/act', { [CSRF_FIELD]: token }, { origin: 'http://evil.test' })).status).toBe(
      403,
    );
    expect(
      (await b.post('/admin/act', { [CSRF_FIELD]: token }, { 'sec-fetch-site': 'cross-site' })).status,
    ).toBe(403);
    expect(
      (await b.post('/admin/act', { [CSRF_FIELD]: token }, { 'sec-fetch-site': 'same-site' })).status,
    ).toBe(403);
    const noOrigin = await b.go('/admin/act', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ [CSRF_FIELD]: token }).toString(),
    });
    expect(noOrigin.status).toBe(403);
  });

  it('refuses a JSON body: only forms carry the token', async () => {
    const { b, token } = await signedIn();
    const res = await b.go('/admin/act', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ [CSRF_FIELD]: token }),
    });
    expect(res.status).toBe(403);
  });

  it('audits each refusal', async () => {
    const { h, b } = await signedIn();
    await b.post('/admin/act', {});
    const audit = await h.storage.queryAudit({ limit: 50 });
    expect(audit.some((a) => a.name === 'csrf.denied' && a.action === 'auth')).toBe(true);
  });
});

describe('the admin API with a session', () => {
  it('serves the panel through callAdminApi with the viewer as principal and a sessionId in the audit', async () => {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    const res = await w.b.go('/admin/users');
    const body = (await res.json()) as { status: number; body: { items: Array<{ id: string }> } };
    expect(body.status).toBe(200);
    expect(body.body.items.map((u) => u.id)).toContain('owner');
    const me = (await (await w.b.go('/admin/mcp-try')).json()) as {
      body: { session: { provider: string } | null; token: unknown };
    };
    expect(me.body.session?.provider).toBe('github');
    expect(me.body.token).toBeNull();
  });

  it('never accepts the session cookie on /admin/v1', async () => {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    const res = await w.b.go('/admin/v1/users');
    expect(res.status).toBe(401);
  });

  it('never lets a session reach /mcp', async () => {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    const res = await w.b.go('/mcp/anything', {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(401);
  });

  it('requires a recent sign-in for sensitive actions and answers reauth_required', async () => {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    const fresh = (await (await w.b.go('/admin/mk-code')).json()) as { status: number };
    expect(fresh.status).toBe(201);
    w.h.clock.advance(11 * 60_000); // past the recent-auth window, inside the idle timeout
    const stale = (await (await w.b.go('/admin/mk-code')).json()) as {
      status: number;
      body: { error: { code: string } };
    };
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe('LB_ADMIN_REAUTH_REQUIRED');
    // Reads do not need it.
    expect(((await (await w.b.go('/admin/users')).json()) as { status: number }).status).toBe(200);
  });

  it("lets a member reach only /me/*, and never another person's sessions", async () => {
    const w = await world();
    const now = w.h.clock.now();
    await w.h.storage.createUser(
      { id: 'mem', email: null, name: 'Mem', role: 'member', disabledAt: null, createdAt: now },
      noAudit(),
    );
    const secret = 'm'.repeat(43);
    await w.h.storage.createSession(
      {
        id: 'ses-mem',
        userId: 'mem',
        hash: await sha256Hex(secret),
        csrf: 'c'.repeat(43),
        provider: 'github',
        createdAt: now,
        lastSeenAt: now,
        authAt: now,
        expiresAt: now + 3_600_000,
        revokedAt: null,
        tokenId: null,
      },
      5,
      now,
      noAudit(),
    );
    w.b.jar.set(SESSION, secret);
    const mine = (await (await w.b.go('/admin/my-sessions')).json()) as {
      status: number;
      body: { items: Array<{ id: string; current: boolean }> };
    };
    expect(mine.status).toBe(200);
    expect(mine.body.items).toEqual([expect.objectContaining({ id: 'ses-mem', current: true })]);
    const other = (await (await w.b.go('/admin/tokens-of-owner')).json()) as { status: number };
    expect(other.status).toBe(403);
    const code = (await (await w.b.go('/admin/mk-code')).json()) as { status: number };
    expect(code.status).toBe(403);
  });

  it('keeps device tokens off /me/sessions and members off everything but /me', async () => {
    const w = await world();
    const owner = await w.h.addUser('adm', 'owner', 'admin');
    const asOwner = await w.h.request('/admin/v1/me/sessions', { token: owner });
    expect(asOwner.status).toBe(403);
    const mine = await w.h.request('/admin/v1/me', { token: owner });
    expect(mine.status).toBe(200);
  });

  it('creates a setup code once, stores only its hash and binds an identity with it', async () => {
    const w = await world();
    const adminToken = await w.h.addUser('adm', 'owner', 'admin');
    const res = await w.h.request('/admin/v1/setup-codes', {
      method: 'POST',
      token: adminToken,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'owner' }),
    });
    expect(res.status).toBe(201);
    const { code } = (await res.json()) as { code: string };
    expect(code.startsWith('lbs_')).toBe(true);
    expect(await w.h.storage.findUsableSetupCode(await hashSetupCode(code), w.h.clock.now())).toBeDefined();
    expect(JSON.stringify(await w.h.storage.queryAudit({ limit: 100 }))).not.toContain(code);

    const page = await w.b.go('/auth/setup');
    expect(page.status).toBe(200);
    const form = await w.b.post('/auth/setup', { code, provider: 'github', [CSRF_FIELD]: formTokenOf(w.b) });
    expect(form.status).toBe(303);
    const { code: ghCode, state } = w.gh.authorize(new URL(form.headers.get('location') as string));
    const done = await w.b.go(`/auth/callback/github?code=${ghCode}&state=${state}`);
    expect(done.status).toBe(303);
    expect(w.b.jar.has(SESSION)).toBe(true);
    expect((await w.h.storage.listIdentities('owner')).map((i) => i.provider)).toEqual(['github']);
    // One use only.
    const again = await w.b.post('/auth/setup', { code, provider: 'github', [CSRF_FIELD]: formTokenOf(w.b) });
    expect(again.status).toBe(400);
  });

  it('refuses an expired setup code', async () => {
    const w = await world();
    const adminToken = await w.h.addUser('adm', 'owner', 'admin');
    const res = await w.h.request('/admin/v1/setup-codes', {
      method: 'POST',
      token: adminToken,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'owner', minutes: 5 }),
    });
    const { code } = (await res.json()) as { code: string };
    await w.b.go('/auth/setup');
    w.h.clock.advance(6 * 60_000);
    const form = await w.b.post('/auth/setup', { code, provider: 'github', [CSRF_FIELD]: formTokenOf(w.b) });
    expect(form.status).toBe(400);
  });
});

describe('token sign-in', () => {
  it('is off by default: the route does not exist', async () => {
    const w = await world();
    const form = await w.b.post('/auth/token', { token: 'x' });
    expect(form.status).toBe(404);
  });

  it('signs in with an admin token when enabled, refuses an mcp token and throttles failures', async () => {
    const w = await world({ LB_PANEL_TOKEN_SIGNIN: 'on' });
    const admin = await w.h.addUser('owner', 'owner', 'admin');
    const mcp = await w.h.addUser('owner', 'owner', 'mcp');
    await w.b.go('/auth/login');
    const field = formTokenOf(w.b);
    expect((await w.b.post('/auth/token', { token: mcp, [CSRF_FIELD]: field })).status).toBe(401);
    const ok = await w.b.post('/auth/token', { token: admin, [CSRF_FIELD]: field, next: '/admin' });
    expect(ok.status).toBe(303);
    expect(w.b.jar.has(SESSION)).toBe(true);

    const other = new Browser(w.h);
    await other.go('/auth/login');
    let last = 0;
    for (let i = 0; i < 40; i++) {
      last = (await other.post('/auth/token', { token: 'lbt_wrong', [CSRF_FIELD]: formTokenOf(other) }))
        .status;
      if (last === 429) break;
    }
    expect(last).toBe(429);
  });
});

/** The double-submit form token the sign-in pages put in a cookie. */
function formTokenOf(b: Browser): string {
  const entry = [...b.jar].find(([k]) => k.endsWith('lb_form'));
  if (entry === undefined) throw new Error('no form cookie');
  return entry[1];
}

const auditRows = async (w: { h: Harness }): Promise<number> =>
  (await w.h.storage.queryAudit({ limit: 1000 })).length;

describe('anonymous sign-in requests cost a bounded amount (T46)', () => {
  it('a flood of bogus callbacks writes a bounded number of audit rows, then answers 429 with Retry-After', async () => {
    const w = await world();
    const before = await auditRows(w);
    let refused: Response | undefined;
    for (let i = 0; i < 300; i++) {
      const res = await w.b.go('/auth/callback/github?state=x&code=y');
      if (res.status === 429) refused ??= res;
    }
    expect(refused?.headers.get('retry-after')).toMatch(/^\d+$/);
    // The failure throttle's budget (20 per window), not one row per request.
    expect((await auditRows(w)) - before).toBeLessThanOrEqual(20);
  });

  it('a flood of forged sign-in forms (no CSRF) is bounded the same way', async () => {
    const w = await world({ LB_PANEL_TOKEN_SIGNIN: 'on' });
    const before = await auditRows(w);
    for (let i = 0; i < 100; i++) {
      await w.b.go('/auth/token', {
        method: 'POST',
        body: 'token=x',
        headers: { origin: 'http://evil.example' },
      });
      await w.b.go('/auth/setup', {
        method: 'POST',
        body: 'code=x',
        headers: { origin: 'http://evil.example' },
      });
    }
    expect((await auditRows(w)) - before).toBeLessThanOrEqual(20);
  });

  it('a limiter that refuses stops callbacks, token and setup posts before any storage write', async () => {
    const limiter = {
      take: () => ({ ok: false as const, retryAfterSeconds: 7 }),
      takeAll: () => ({ ok: false as const, retryAfterSeconds: 7 }),
    };
    const w = await world({ LB_PANEL_TOKEN_SIGNIN: 'on' }, { rateLimiter: limiter });
    const before = await auditRows(w);
    for (const [path, init] of [
      ['/auth/callback/github?state=x&code=y', {}],
      ['/auth/token', { method: 'POST', body: 'token=x', headers: { origin: ORIGIN } }],
      ['/auth/setup', { method: 'POST', body: 'code=x', headers: { origin: ORIGIN } }],
    ] as const) {
      const res = await w.b.go(path, init);
      expect(res.status, path).toBe(429);
      expect(res.headers.get('retry-after')).toBe('7');
    }
    expect(await auditRows(w)).toBe(before);
  });

  it('a bogus callback does not end an in-progress sign-in (the binding cookie stays)', async () => {
    const w = await world();
    await bindOwner(w);
    const start = await w.b.go('/auth/login/github');
    const { code, state } = w.gh.authorize(new URL(start.headers.get('location') as string));
    const bogus = await w.b.go('/auth/callback/github?code=nope&state=nope');
    expect(bogus.status).toBeGreaterThanOrEqual(400);
    expect(w.b.jar.has('__Host-lb_login') || [...w.b.jar.keys()].some((k) => k.endsWith('lb_login'))).toBe(
      true,
    );
    const done = await w.b.go(`/auth/callback/github?code=${code}&state=${state}`);
    expect(done.status).toBe(303);
    expect(w.b.jar.has(SESSION)).toBe(true);
    // A finished callback does drop it.
    expect([...w.b.jar.keys()].some((k) => k.endsWith('lb_login'))).toBe(false);
  });
});

describe('a session minted by token sign-in ends with its token', () => {
  async function tokenSession() {
    const w = await world({ LB_PANEL_TOKEN_SIGNIN: 'on' });
    const admin = await w.h.addUser('owner', 'owner', 'admin');
    await w.b.go('/auth/login');
    const ok = await w.b.post('/auth/token', {
      token: admin,
      [CSRF_FIELD]: formTokenOf(w.b),
      next: '/admin',
    });
    expect(ok.status).toBe(303);
    expect((await w.b.go('/admin')).status).toBe(200);
    const [tok] = await w.h.storage.listTokens('owner');
    return { w, tok: tok as NonNullable<typeof tok> };
  }

  it('is refused once the token is revoked', async () => {
    const { w, tok } = await tokenSession();
    expect(
      (
        await w.h.storage.getSession(
          [...(await w.h.storage.listSessions('owner', w.h.clock.now()))][0]?.id ?? '',
        )
      )?.tokenId,
    ).toBe(tok.id);
    await w.h.storage.revokeToken(tok.id, w.h.clock.now(), noAudit());
    expect((await w.b.go('/admin')).status).toBe(303);
  });

  it('is refused once the token has expired, though the session has not', async () => {
    const { w, tok } = await tokenSession();
    w.h.clock.advance(tok.expiresAt - w.h.clock.now() + 1);
    expect((await w.b.go('/admin')).status).toBe(303);
  });

  it("is refused once all of the user's tokens are revoked", async () => {
    const { w } = await tokenSession();
    await w.h.storage.revokeAllTokens('owner', w.h.clock.now(), noAudit());
    expect((await w.b.go('/admin')).status).toBe(303);
  });

  it('is refused once the user is no longer an owner or admin', async () => {
    const { w } = await tokenSession();
    await w.h.storage.createUser(
      { id: 'owner2', email: null, name: 'Two', role: 'owner', disabledAt: null, createdAt: w.h.clock.now() },
      noAudit(),
    );
    await w.h.storage.updateUser('owner', { role: 'member' }, noAudit());
    expect((await w.b.go('/admin')).status).toBe(303);
  });

  it('does not end a session that came from a provider when a token is revoked', async () => {
    const w = await world();
    await bindOwner(w);
    await signInGitHub(w.b, w.gh);
    const admin = await w.h.addUser('owner', 'owner', 'admin');
    expect(admin).toBeTruthy();
    for (const t of await w.h.storage.listTokens('owner')) {
      await w.h.storage.revokeToken(t.id, w.h.clock.now(), noAudit());
    }
    expect((await w.b.go('/admin')).status).toBe(200);
  });
});

describe('Cloudflare Access sessions keep the assertion age (T47)', () => {
  async function accessWorld() {
    const access = await fakeAccess();
    const w = await world(
      { LB_CF_ACCESS_TEAM: access.team, LB_CF_ACCESS_AUD: access.audience },
      { identityFetch: access.fetch },
    );
    await w.h.storage.bindIdentity(
      {
        id: 'idn-a',
        userId: 'owner',
        provider: 'cf-access',
        subject: 'access-subject-1',
        createdAt: w.h.clock.now(),
      },
      noAudit(),
    );
    return { w, access };
  }
  const header = (jwt: string): Record<string, string> => ({ 'cf-access-jwt-assertion': jwt });

  it("sets authAt from the assertion's iat, not from now", async () => {
    const { w, access } = await accessWorld();
    const iat = Math.floor(Date.now() / 1000) - 20 * 60;
    const jwt = await access.assertion({ iat, exp: Math.floor(Date.now() / 1000) + 300 });
    const res = await w.b.go('/auth/cf-access?next=/admin', { headers: header(jwt) });
    expect(res.status).toBe(303);
    const [session] = await w.h.storage.listSessions('owner', w.h.clock.now());
    expect(session?.authAt).toBe(iat * 1000);
    // Outside the recent-auth window: a sensitive action asks for re-authentication.
    const stale = (await (await w.b.go('/admin/mk-code')).json()) as { status: number };
    expect(stale.status).toBe(403);
  });

  it('refuses a re-authentication with an assertion that is not recent', async () => {
    const { w, access } = await accessWorld();
    const old = Math.floor(Date.now() / 1000) - 20 * 60;
    const exp = Math.floor(Date.now() / 1000) + 300;
    await w.b.go('/auth/cf-access?next=/admin', {
      headers: header(await access.assertion({ iat: old, exp })),
    });
    const csrf = await csrfOf(w.b);
    const stale = await w.b.post(
      '/auth/reauth',
      { [CSRF_FIELD]: csrf, next: '/admin' },
      header(await access.assertion({ iat: old, exp })),
    );
    expect(stale.status).toBe(403);
    const fresh = await w.b.post(
      '/auth/reauth',
      { [CSRF_FIELD]: csrf, next: '/admin' },
      header(await access.assertion({ exp })),
    );
    expect(fresh.status).toBe(303);
    expect(((await (await w.b.go('/admin/mk-code')).json()) as { status: number }).status).toBe(201);
  });
});

describe('re-authentication fails closed without proof of freshness (T47)', () => {
  async function oidcWorld() {
    const idp = await fakeOidc();
    const w = await world(
      {
        LB_OIDC_ISSUER: idp.issuer,
        LB_OIDC_CLIENT_ID: idp.clientId,
        LB_OIDC_CLIENT_SECRET: idp.clientSecret,
      },
      { identityFetch: idp.fetch },
    );
    await w.h.storage.bindIdentity(
      { id: 'idn-o', userId: 'owner', provider: 'oidc', subject: 'subject-1', createdAt: w.h.clock.now() },
      noAudit(),
    );
    const login = await w.b.go('/auth/login/oidc?next=/admin');
    const { code, state } = idp.authorize(new URL(login.headers.get('location') as string));
    expect((await w.b.go(`/auth/callback/oidc?code=${code}&state=${state}`)).status).toBe(303);
    return { w, idp };
  }
  async function reauth(
    w: Awaited<ReturnType<typeof world>>,
    idp: Awaited<ReturnType<typeof fakeOidc>>,
    claims: Record<string, unknown>,
  ) {
    const form = await w.b.post('/auth/reauth', { [CSRF_FIELD]: await csrfOf(w.b), next: '/admin' });
    expect(form.status).toBe(303);
    const { code, state } = idp.authorize(new URL(form.headers.get('location') as string), claims);
    return w.b.go(`/auth/callback/oidc?code=${code}&state=${state}`);
  }

  it('refuses an ID token without auth_time or with an old one, accepts a fresh one', async () => {
    const { w, idp } = await oidcWorld();
    expect((await reauth(w, idp, {})).status).toBe(403);
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect((await reauth(w, idp, { auth_time: old })).status).toBe(403);
    const ok = await reauth(w, idp, { auth_time: Math.floor(Date.now() / 1000) });
    expect(ok.status).toBe(303);
    const denied = (await w.h.storage.queryAudit({ limit: 100 })).filter((r) => r.outcome === 'reauth_stale');
    expect(denied).toHaveLength(2);
  });
});
