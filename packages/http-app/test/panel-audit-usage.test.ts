// SPDX-License-Identifier: Apache-2.0
// The audit viewer and the usage screens (P5-05), driven through the real mounted panel with a fake GitHub sign-in,
// plus the admin API routes behind them and the per-tool usage counting of a finished tool call.
import type { NewAuditRow } from '@livesearch-bridge/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import { utcDay } from '../src/audit.ts';
import { type Harness, HOST, makeHarness, noAudit, text } from './harness.ts';

const ORIGIN = `http://${HOST}`;
const HOSTILE = `<script>alert(1)</script>"'><img src=x onerror=alert(2)>`;
const SECRET_VALUE = 'zebra mountain lantern';

let harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});

interface World {
  readonly h: Harness;
  readonly owner: string;
  readonly member: string;
  readonly day: string;
}

/** A server with an owner and a member who can both sign in with GitHub, and a workspace with a hostile name. */
async function world(): Promise<World> {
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
  const people: Array<[string, string, 'owner' | 'member', number]> = [
    ['owner', `Ann ${HOSTILE}`, 'owner', 1],
    ['member', 'Mia Member', 'member', 2],
  ];
  for (const [id, name, role, subject] of people) {
    await h.storage.createUser(
      { id, email: `${id}@example.test`, name, role, disabledAt: null, createdAt: now },
      noAudit(),
    );
    await h.storage.bindIdentity(
      { id: `idn-${id}`, userId: id, provider: 'github', subject: String(subject), createdAt: now },
      noAudit(),
    );
  }
  const signIn = async (subject: number): Promise<string> => {
    gh.user = { ...gh.user, id: subject };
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
    expect((await go(`/auth/callback/github?code=${code}&state=${state}`)).status).toBe(303);
    return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  };
  const w = { h, owner: await signIn(1), member: await signIn(2), day: utcDay(now) };
  return w;
}

const row = (n: number, over: Partial<NewAuditRow> = {}): NewAuditRow => ({
  at: 1_700_000_000_000 + n * 1000,
  requestId: `req-${n}`,
  userId: 'owner',
  tokenId: null,
  workspaceId: null,
  scopes: [],
  action: 'tool',
  name: 'search_products',
  target: null,
  argNames: ['phrase'],
  upstreamRequests: 1,
  durationMs: 5,
  outcome: 'ok',
  keyFingerprint: null,
  ...over,
});

const page = async (w: World, path: string, who: 'owner' | 'member' = 'owner'): Promise<Response> =>
  w.h.request(path, { headers: { cookie: w[who] } });

const hrefs = (html: string): string[] =>
  [...html.matchAll(/href="([^"]*)"/g)].map((m) => (m[1] as string).replaceAll('&amp;', '&'));

describe('the audit screen', () => {
  it('shows users and workspaces by name, escaped, newest first, with argument names only', async () => {
    const w = await world();
    await w.h.addUser('u1');
    await w.h.addWorkspace('main', 'u1');
    await w.h.addWorkspace('other', 'u1', { name: `Main ${HOSTILE}`, dailyQuota: 10 });
    await w.h.storage.appendAudit(row(1, { workspaceId: 'ws_other', name: 'get_schema' }));
    await w.h.storage.appendAudit(
      row(2, {
        workspaceId: 'ws_main',
        outcome: 'LB_UPSTREAM_AUTH',
        sessionId: 'abcdef012345',
        argNames: ['phrase', 'limit'],
      }),
    );
    const res = await page(w, '/admin/audit');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain(HOSTILE);
    expect(html).toContain('Ann &lt;script&gt;');
    expect(html).toContain('Main &lt;script&gt;');
    expect(html).toContain('LB_UPSTREAM_AUTH');
    expect(html).toContain('phrase, limit');
    expect(html).toContain('abcdef01');
    expect(html).not.toContain('abcdef012345');
    expect(html.indexOf('search_products')).toBeLessThan(html.indexOf('get_schema'));
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\sstyle=/);
  });

  it('never shows an argument value a caller sent', async () => {
    const w = await world();
    const token = await w.h.addUser('u1');
    await w.h.addWorkspace('main', 'u1');
    const client = await w.h.connect('main', token);
    await client.callTool({ name: 'search_products', arguments: { phrase: SECRET_VALUE, limit: 1 } });
    const html = await (await page(w, '/admin/audit?tool=search_products')).text();
    expect(html).not.toContain(SECRET_VALUE);
    expect(html).toContain('limit, phrase');
    const json = await (await page(w, '/admin/audit?tool=search_products')).text();
    expect(json).not.toContain(SECRET_VALUE);
  });

  it('filters by user, workspace, tool, kind, outcome and days, and says what it ignored', async () => {
    const w = await world();
    await w.h.addUser('u1');
    await w.h.addWorkspace('main', 'u1');
    const day = (d: string) => Date.parse(`${d}T12:00:00Z`);
    await w.h.storage.appendAudit(
      row(1, { at: day('2026-03-01'), name: 'alpha_tool', workspaceId: 'ws_main' }),
    );
    await w.h.storage.appendAudit(
      row(2, { at: day('2026-03-02'), name: 'beta_tool', userId: 'member', outcome: 'LB_BUDGET_EXHAUSTED' }),
    );
    await w.h.storage.appendAudit(row(3, { at: day('2026-03-03'), name: 'user.create', action: 'admin' }));
    const names = async (query: string): Promise<string> => {
      const html = await (await page(w, `/admin/audit?${query}`)).text();
      return ['alpha_tool', 'beta_tool', 'user.create'].filter((n) => html.includes(`: ${n}<`)).join(',');
    };
    expect(await names('')).toBe('alpha_tool,beta_tool,user.create');
    expect(await names('tool=beta_tool')).toBe('beta_tool');
    expect(await names('user=member')).toBe('beta_tool');
    expect(await names('workspace=ws_main')).toBe('alpha_tool');
    expect(await names('action=admin')).toBe('user.create');
    expect(await names('outcome=errors')).toBe('beta_tool');
    expect(await names('outcome=ok')).toBe('alpha_tool,user.create');
    expect(await names('code=LB_BUDGET_EXHAUSTED')).toBe('beta_tool');
    expect(await names('from=2026-03-02&to=2026-03-02')).toBe('beta_tool');
    expect(await names('from=2026-03-02')).toBe('beta_tool,user.create');
    const bad = await (await page(w, '/admin/audit?from=yesterday&tool=%3Cb%3E')).text();
    expect(bad).toContain('role="alert"');
    expect(bad).not.toContain('<b>');
    expect(await names('code=not-a-code')).toBe('alpha_tool,beta_tool,user.create');
  });

  it('pages newest first with a cursor, keeping the filters, without gaps or repeats', async () => {
    const w = await world();
    for (let n = 1; n <= 120; n++) {
      await w.h.storage.appendAudit(row(n, { name: n % 2 === 0 ? 'even_tool' : 'odd_tool' }));
    }
    const seen: string[] = [];
    let path: string | undefined = '/admin/audit?tool=even_tool';
    let pages = 0;
    while (path !== undefined && pages < 5) {
      const html: string = await (await page(w, path)).text();
      pages++;
      expect(html).not.toContain('odd_tool</');
      seen.push(...[...html.matchAll(/req-(\d+)/g)].map((m) => m[1] as string));
      const older: string | undefined = hrefs(html).find((h) => h.includes('cursor='));
      if (older !== undefined) {
        expect(older).toContain('tool=even_tool');
        expect(older).toMatch(/^\/admin\/audit\?/);
      }
      path = older;
    }
    // Row details carry the request ids; 60 rows match, 50 on the first page.
    expect(pages).toBe(2);
    expect(new Set(seen).size).toBe(60);
    expect(seen).toHaveLength(60);
  });

  it('is closed to members, signed-out visitors and a hostile cursor is ignored', async () => {
    const w = await world();
    expect((await page(w, '/admin/audit', 'member')).status).toBe(403);
    expect((await page(w, '/admin/usage', 'member')).status).toBe(403);
    expect((await w.h.request('/admin/audit')).status).toBe(303);
    expect((await page(w, '/admin/audit?cursor=%27%20OR%201%3D1')).status).toBe(200);
    expect((await page(w, '/admin/audit?user=%27%3B--&workspace=%00')).status).toBe(200);
  });
});

describe('the usage screen', () => {
  it('shows days against the quota and per-tool counts, with names escaped', async () => {
    const w = await world();
    const token = await w.h.addUser('u1');
    await w.h.addWorkspace('main', 'u1');
    await w.h.addWorkspace('other', 'u1', { name: `Main ${HOSTILE}`, dailyQuota: 10 });
    const client = await w.h.connect('main', token);
    for (let i = 0; i < 3; i++) {
      await client.callTool({ name: 'search_products', arguments: { phrase: 'tent', limit: 1 } });
    }
    await w.h.storage.addUsage('ws_other', '2020-01-01', 1, 1);
    await w.h.storage.addUsage('ws_other', w.day, 4, 4); // outside the 30 days
    const html = await (await page(w, '/admin/usage')).text();
    expect(html).not.toContain(HOSTILE);
    expect(html).toContain('Main &lt;script&gt;');
    expect(html).toContain('<meter');
    expect(html).toContain('4 of 10 (40%)');
    expect(html).toContain('search_products');
    expect(html).not.toContain('2020-01-01');
    expect(html).not.toMatch(/\sstyle=/);
    const one = await (await page(w, '/admin/usage?workspace=ws_main')).text();
    expect(one).toContain('search_products');
    const none = await page(w, '/admin/usage?workspace=nope');
    expect(none.status).toBe(200);
    expect(await none.text()).toContain('That workspace was not found');
  });
});

describe('usage per person', () => {
  it('a member sees their own on "my access" and nobody else; an owner sees everyone', async () => {
    const w = await world();
    await w.h.addUser('zed-other');
    await w.h.addWorkspace('main', 'zed-other');
    await w.h.storage.createGrant(
      {
        id: 'gr_member',
        workspaceId: 'ws_main',
        userId: 'member',
        scopes: null,
        groups: null,
        tools: null,
        callBudget: null,
        dailyQuota: 40,
        createdAt: w.h.clock.now(),
      },
      noAudit(),
    );
    const use = (userId: string, n: number) =>
      w.h.storage.recordToolCall(row(n, { at: w.h.clock.now(), userId, workspaceId: 'ws_main' }), {
        workspaceId: 'ws_main',
        day: w.day,
        calls: 1,
        upstreamRequests: n,
        grant: { userId, upstreamRequests: n },
      });
    await use('member', 7);
    await use('zed-other', 913);
    const me = await (await page(w, '/admin/me', 'member')).text();
    expect(me).toContain('My daily quota');
    // Their 7 upstream requests of today and their quota of 40; nothing of the other person.
    expect(me).toContain('<td>7</td>');
    expect(me).toContain('<td>40</td>');
    expect(me).not.toContain('913');
    expect(me).not.toContain('zed-other');
    expect((await page(w, '/admin/usage', 'member')).status).toBe(403);
    const all = await (await page(w, '/admin/usage')).text();
    expect(all).toContain('zed-other');
    expect(all).toContain('913');
    expect(all).toContain('7 of 40 (18%)');
  });
});

describe('the usage and audit API', () => {
  it('refuses members and validates ranges and filters', async () => {
    const w = await world();
    const admin = await w.h.addUser('a1', 'admin', 'admin');
    const member = await w.h.addUser('m1', 'member');
    const get = (path: string, token: string) => w.h.request(path, { token });
    for (const path of ['/admin/v1/usage', '/admin/v1/usage/tools']) {
      expect([401, 403]).toContain((await get(path, member)).status);
      expect((await get(path, admin)).status).toBe(200);
      expect((await get(`${path}?from=2026-01-01&to=2026-04-01`, admin)).status).toBe(400); // 91 days
      expect((await get(`${path}?from=2026-01-01&to=2026-03-31`, admin)).status).toBe(200); // 90 days
      expect((await get(`${path}?from=2026-02-02&to=2026-02-01`, admin)).status).toBe(400);
      expect((await get(`${path}?from=2026-02-30&to=2026-03-01`, admin)).status).toBe(400);
      expect((await get(`${path}?from=nope`, admin)).status).toBe(400);
      expect((await get(`${path}?workspace=${encodeURIComponent('a b')}`, admin)).status).toBe(400);
      expect((await get(`${path}?extra=1`, admin)).status).toBe(400);
    }
    expect((await get('/admin/v1/audit?outcome=bad', admin)).status).toBe(400);
    expect((await get('/admin/v1/audit?name=a%20b', admin)).status).toBe(400);
    expect((await get('/admin/v1/audit?errorsOnly=maybe', admin)).status).toBe(400);
    expect((await get('/admin/v1/audit?errorsOnly=true&name=x&outcome=LB_X', admin)).status).toBe(200);
  });

  it('reports a day of usage and filters the audit by outcome', async () => {
    const w = await world();
    const admin = await w.h.addUser('a1', 'admin', 'admin');
    const token = await w.h.addUser('u1');
    await w.h.addWorkspace('main', 'u1');
    const client = await w.h.connect('main', token);
    await client.callTool({ name: 'search_products', arguments: { phrase: 'tent', limit: 1 } });
    const usage = (await (
      await w.h.request('/admin/v1/usage?workspace=ws_main', { token: admin })
    ).json()) as {
      to: string;
      items: Array<{ day: string; calls: number }>;
    };
    expect(usage.to).toBe(w.day);
    expect(usage.items).toHaveLength(1);
    const tools = (await (await w.h.request('/admin/v1/usage/tools', { token: admin })).json()) as {
      items: Array<{ tool: string; calls: number; upstreamRequests: number }>;
    };
    expect(tools.items.find((t) => t.tool === 'search_products')?.calls).toBe(1);
    const errors = (await (
      await w.h.request('/admin/v1/audit?errorsOnly=true', { token: admin })
    ).json()) as {
      items: unknown[];
    };
    expect(errors.items).toHaveLength(0);
  });
});

describe('per-tool counting of a finished tool call', () => {
  it('adds the call to its tool in the one query that writes the audit row', async () => {
    const w = await world();
    const token = await w.h.addUser('u1');
    await w.h.addWorkspace('main', 'u1');
    const client = await w.h.connect('main', token);
    const result = await client.callTool({ name: 'whoami', arguments: { probe: false } });
    expect(text(result)).toBeTruthy();
    await client.callTool({ name: 'whoami', arguments: { probe: false } });
    const range = { fromDay: w.day, toDay: w.day, workspaceId: 'ws_main' };
    const tools = await w.h.storage.listToolUsage(range);
    expect(tools.find((t) => t.tool === 'whoami')?.calls).toBe(2);
    const total = (await w.h.storage.listUsage(range))[0];
    expect(total?.calls).toBe(tools.reduce((n, t) => n + t.calls, 0));

    // recordToolCall stays ONE database query (one D1 batch), whatever it writes.
    const before = w.h.queries();
    await w.h.storage.recordToolCall(row(1, { workspaceId: 'ws_main', name: 'whoami' }), {
      workspaceId: 'ws_main',
      day: w.day,
      calls: 1,
      upstreamRequests: 1,
    });
    expect(w.h.queries() - before).toBe(1);
  });
});
