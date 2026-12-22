// SPDX-License-Identifier: Apache-2.0
// The write pipeline on the team server (ADR-0021): the owner-only switches, approval through elicitation over
// stateless HTTP and through the admin API of a panel session, who may see and decide a change, and the limits.
import { sha256Hex } from '@livesearch-bridge/auth';
import { CHANGE_TTL_MS } from '@livesearch-bridge/core';
import type { Role } from '@livesearch-bridge/storage';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import { adminTestKeys, FAKE_ADMIN_API_KEY, FakeLiveSearch } from '../../core/test/harness/index.ts';
import { type AppEnv, callAdminApi } from '../src/index.ts';
import { type Harness, HOST, makeHarness, noAudit } from './harness.ts';

const ORIGIN = `http://${HOST}`;
const GROUPS = ['core', 'search', 'writes'];
const NEW = { type: 'one_way', anchor: 'stove', terms: ['burner'] };

const open: Harness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

/** A panel of one route: `/admin/api/*?m=POST` calls the admin API with the session's own authority. */
function stubPanel(): Hono<AppEnv> {
  const panel = new Hono<AppEnv>();
  panel.all('/api/*', async (c) => {
    const url = new URL(c.req.url);
    const method = (c.req.method === 'GET' ? 'GET' : url.searchParams.get('m')) as 'GET' | 'POST' | 'PATCH';
    const path = url.pathname.replace(/^\/admin\/api/, '') + (url.searchParams.get('q') ?? '');
    let body: unknown;
    if (c.req.method === 'POST') {
      const json = new URLSearchParams(await c.req.text()).get('json');
      if (json !== null && json !== '') body = JSON.parse(json);
    }
    return c.json(await callAdminApi(c, method, path, body));
  });
  return panel;
}

interface Answer {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON answers
  body: any;
}

async function world(options: Parameters<typeof makeHarness>[0] = {}) {
  const gh = new FakeGitHub();
  const fake = new FakeLiveSearch({ admin: { writable: true } });
  const h = await makeHarness({
    admin: true,
    fake,
    identityEnv: {
      LB_PUBLIC_URL: ORIGIN,
      LB_GITHUB_CLIENT_ID: 'gh-client-id',
      LB_GITHUB_CLIENT_SECRET: gh.clientSecret,
    },
    identityFetch: gh.fetch,
    panel: stubPanel(),
    ...options,
  });
  open.push(h);
  // The admin tier signs its requests: the loopback upstream must not swap the key.
  h.setUpstreamKey(undefined);
  const mcp = new Map<string, string>();
  const bearer = new Map<string, string>();
  const secrets = new Map<string, string>();

  async function person(id: string, role: Role = 'member'): Promise<void> {
    mcp.set(id, await h.addUser(id, role, 'mcp'));
    if (role !== 'member') bearer.set(id, await h.addUser(id, role, 'admin'));
    const secret = `${id}-`.padEnd(43, 's');
    const now = h.clock.now();
    await h.storage.createSession(
      {
        id: `ses-${id}`,
        userId: id,
        hash: await sha256Hex(secret),
        csrf: id.padEnd(43, 'c'),
        provider: 'github',
        createdAt: now,
        lastSeenAt: now,
        authAt: now,
        expiresAt: now + 8 * 3_600_000,
        revokedAt: null,
        tokenId: null,
      },
      5,
      now,
      noAudit(),
    );
    secrets.set(id, secret);
  }

  /** With a device token of scope `admin`. */
  async function api(who: string, method: string, path: string, body?: unknown): Promise<Answer> {
    const res = await h.request(`/admin/v1${path}`, {
      method,
      token: bearer.get(who) as string,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  }

  /** As the panel does it: a signed-in session, in process. */
  async function session(who: string, method: string, path: string, body?: unknown): Promise<Answer> {
    const [pathname, query] = path.split('?', 2) as [string, string | undefined];
    const headers = { cookie: `lb_session=${secrets.get(who)}`, host: HOST };
    const res =
      method === 'GET'
        ? await h.request(
            `/admin/api${pathname}${query === undefined ? '' : `?q=${encodeURIComponent(`?${query}`)}`}`,
            { headers },
          )
        : await h.request(`/admin/api${pathname}?m=${method}`, {
            method: 'POST',
            headers: {
              ...headers,
              'content-type': 'application/x-www-form-urlencoded',
              origin: ORIGIN,
              'sec-fetch-site': 'same-origin',
            },
            body: new URLSearchParams({
              _csrf: who.padEnd(43, 'c'),
              json: body === undefined ? '' : JSON.stringify(body),
            }).toString(),
          });
    expect(res.status).toBe(200);
    const out = (await res.json()) as Answer;
    return { status: out.status, body: out.body };
  }

  /** An MCP client; `answer` set: it declares elicitation and answers every prompt with it. */
  async function client(
    who: string,
    answer?: Record<string, unknown>,
    mode: 'auto' | 'legacy' = 'auto',
  ): Promise<{ client: Client; prompts: string[] }> {
    const prompts: string[] = [];
    const c = new Client(
      { name: 'test', version: '0.0.0' },
      {
        versionNegotiation: { mode },
        ...(answer === undefined ? {} : { capabilities: { elicitation: { form: {} } } }),
      },
    );
    if (answer !== undefined) {
      c.setRequestHandler('elicitation/create', (async (r: { params: { message: string } }) => {
        prompts.push(r.params.message);
        return answer;
      }) as never);
    }
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/shop`), {
        requestInit: { headers: { authorization: `Bearer ${mcp.get(who)}` } },
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set('host', HOST);
          return h.app.fetch(new Request(url, { ...init, headers }));
        },
      }),
    );
    return { client: c, prompts };
  }

  const propose = async (who: string, args: Record<string, unknown> = NEW) => {
    const { client: c } = await client(who);
    const r = await c.callTool({ name: 'create_synonym_group', arguments: args });
    return r.structuredContent as { status: string; change_id: string; approval_url?: string };
  };

  await person('olga', 'owner');
  await person('adam', 'admin');
  await person('wren');
  await person('rory');
  await person('nina');
  await h.addWorkspace('shop', 'wren');
  const keys = await adminTestKeys();
  const cred = await api('olga', 'POST', '/admin-credentials', {
    name: 'ops-admin',
    gateway: 'production',
    apiKey: FAKE_ADMIN_API_KEY,
    privateKey: keys.privatePem,
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(201);
  const attached = await api('olga', 'PUT', '/scopes/sc_shop/admin-credential', {
    credentialId: cred.body.id,
  });
  expect(attached.status).toBe(200);

  /** Turns writes on as the owner would, for `wren` and `rory`. */
  async function enable(writePolicy: 'requester' | 'second-person' = 'requester'): Promise<void> {
    expect((await api('olga', 'PATCH', '/scopes/sc_shop', { adminWrites: true })).status).toBe(200);
    const patched = await api('olga', 'PATCH', '/workspaces/ws_shop', { groups: GROUPS, writePolicy });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect((await api('olga', 'PATCH', '/grants/gr_shop_wren', { groups: GROUPS })).status).toBe(200);
    const rory = await api('olga', 'POST', '/grants', {
      workspaceId: 'ws_shop',
      userId: 'rory',
      groups: GROUPS,
    });
    expect(rory.status).toBe(201);
    // nina reads the workspace with every group a grant without a list gives: writes is never one of them.
    const nina = await api('olga', 'POST', '/grants', { workspaceId: 'ws_shop', userId: 'nina' });
    expect(nina.status).toBe(201);
  }

  const toolNames = async (who: string): Promise<string[]> =>
    (await (await client(who)).client.listTools()).tools.map((t) => t.name);

  return {
    h,
    fake,
    api,
    session,
    client,
    propose,
    enable,
    toolNames,
    mutations: () => fake.admin.mutations.length,
  };
}

describe('turning writes on', () => {
  it('is for the owner alone, everywhere', async () => {
    const w = await world();
    const refused = async (method: string, path: string, body: unknown) => {
      const r = await w.api('adam', method, path, body);
      expect(r.status, `${method} ${path} ${JSON.stringify(r.body)}`).toBe(403);
    };
    await refused('PATCH', '/scopes/sc_shop', { adminWrites: true });
    await refused('POST', '/workspaces', { name: 'w2', groups: ['core', 'writes'] });
    await refused('PATCH', '/workspaces/ws_shop', { groups: GROUPS });
    await refused('PATCH', '/workspaces/ws_shop', { writePolicy: 'requester' });
    await refused('PATCH', '/workspaces/ws_shop', { writePolicy: 'off' });
    await refused('POST', '/grants', { workspaceId: 'ws_shop', userId: 'rory', groups: GROUPS });
    await refused('PATCH', '/grants/gr_shop_wren', { groups: GROUPS });
    await w.enable();
    await refused('PATCH', '/grants/gr_shop_wren', { callBudget: 5 });
    await refused('PATCH', '/grants/gr_shop_wren', { groups: ['core'] });
    await refused('PUT', '/workspaces/ws_shop/scopes', { scopes: [] });
    expect((await w.api('adam', 'PATCH', '/workspaces/ws_shop', { callBudget: 15 })).status).toBe(200);
    expect((await w.api('adam', 'GET', '/workspaces/ws_shop')).body.writePolicy).toBe('requester');
    expect((await w.api('adam', 'GET', '/scopes/sc_shop')).body.adminWrites).toBe(true);
  });

  it('asks a panel session for a recent sign-in', async () => {
    const w = await world();
    w.h.clock.advance(11 * 60_000);
    for (const [path, body] of [
      ['/scopes/sc_shop', { adminWrites: true }],
      ['/workspaces/ws_shop', { writePolicy: 'requester' }],
    ] as const) {
      const r = await w.session('olga', 'PATCH', path, body);
      expect([r.status, r.body.error.code]).toEqual([403, 'LB_ADMIN_REAUTH_REQUIRED']);
    }
  });

  it('offers write tools only when the policy, the grant and the scope all allow them', async () => {
    const w = await world();
    expect(await w.toolNames('wren')).not.toContain('create_synonym_group');
    await w.enable();
    expect(await w.toolNames('wren')).toContain('create_synonym_group');
    expect(await w.toolNames('nina')).not.toContain('create_synonym_group');
    await w.api('olga', 'PATCH', '/scopes/sc_shop', { adminWrites: false });
    expect(await w.toolNames('wren')).not.toContain('create_synonym_group');
    await w.api('olga', 'PATCH', '/scopes/sc_shop', { adminWrites: true });
    await w.api('olga', 'PATCH', '/workspaces/ws_shop', { writePolicy: 'off' });
    expect(await w.toolNames('wren')).not.toContain('create_synonym_group');
  });

  it('is forgotten when the admin credential is detached, and needs one', async () => {
    const w = await world();
    await w.enable();
    expect((await w.api('olga', 'DELETE', '/scopes/sc_shop/admin-credential')).status).toBeLessThan(300);
    expect((await w.api('olga', 'GET', '/scopes/sc_shop')).body.adminWrites).toBe(false);
    expect((await w.api('olga', 'PATCH', '/scopes/sc_shop', { adminWrites: true })).status).toBe(400);
  });
});

describe('approval through elicitation over stateless HTTP', () => {
  it('applies once, with the audit rows of both steps and no item text in them', async () => {
    const w = await world();
    await w.enable();
    const { client, prompts } = await w.client('wren', { action: 'accept', content: { approve: true } });
    const r = await client.callTool({ name: 'create_synonym_group', arguments: NEW });
    expect(r.structuredContent).toMatchObject({ status: 'applied' });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"burner"');
    expect(w.mutations()).toBe(1);
    const audit = await w.h.storage.queryAudit({ limit: 200 });
    const names = audit.map((a) => a.name).filter((n) => n.startsWith('change.'));
    expect(names.sort()).toEqual([
      'change.apply.create_synonym_group',
      'change.approve.create_synonym_group',
    ]);
    expect(JSON.stringify(audit)).not.toContain('burner');
  });

  it('writes nothing when declined', async () => {
    const w = await world();
    await w.enable();
    const { client } = await w.client('wren', { action: 'decline' });
    const r = await client.callTool({ name: 'create_synonym_group', arguments: NEW });
    expect(r.structuredContent).toMatchObject({ status: 'rejected' });
    expect(w.mutations()).toBe(0);
  });

  it.each(['auto', 'legacy'] as const)(
    'a client that cannot be asked (%s) gets the approval page',
    async (mode) => {
      const w = await world();
      await w.enable();
      const { client } = await w.client('wren', undefined, mode);
      const r = await client.callTool({ name: 'create_synonym_group', arguments: NEW });
      const out = r.structuredContent as { status: string; change_id: string; approval_url: string };
      expect(out.status).toBe('pending');
      expect(out.approval_url).toBe(`${ORIGIN}/admin/changes/${out.change_id}`);
      expect(w.mutations()).toBe(0);
    },
  );

  it('refuses a batch with two calls that change something', async () => {
    const w = await world();
    await w.enable();
    const token = await w.h.addUser('wren2', 'member');
    await w.h.storage.createGrant(
      {
        id: 'gr-wren2',
        workspaceId: 'ws_shop',
        userId: 'wren2',
        scopes: null,
        groups: GROUPS,
        tools: null,
        callBudget: null,
        createdAt: 1,
      },
      noAudit(),
    );
    const call = (id: number) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'create_synonym_group', arguments: NEW },
    });
    const res = await w.h.request('/mcp/shop', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify([call(1), call(2)]),
    });
    expect(res.status).toBe(400);
    expect(await w.h.storage.listChanges({ workspaceId: 'ws_shop', limit: 10 })).toEqual([]);
  });
});

describe('approval on the page', () => {
  it('shows the change to a writer and applies it once', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    const list = await w.session('wren', 'GET', '/changes?limit=10');
    expect(list.body.items.map((c: { id: string }) => c.id)).toEqual([id]);
    const one = await w.session('wren', 'GET', `/changes/${id}`);
    expect(one.body).toMatchObject({
      id,
      workspaceName: 'shop',
      scopeName: 'scope-shop',
      tool: 'create_synonym_group',
      status: 'pending',
      live: true,
      requesterName: 'wren',
      canApprove: true,
      canReject: true,
      blockedReason: null,
      unchanged: [],
    });
    expect(one.body.diff.length).toBeGreaterThan(0);
    expect(typeof one.body.createdAt).toBe('number');
    const done = await w.session('wren', 'POST', `/changes/${id}/approve`);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({
      status: 'applied',
      outcome: 'ok',
      change: { status: 'applied', via: 'page', decidedByName: 'wren', canApprove: false },
    });
    expect(w.mutations()).toBe(1);
    // Replay.
    const again = await w.session('wren', 'POST', `/changes/${id}/approve`);
    expect([again.status, again.body.error.code]).toEqual([409, 'LB_APPROVAL_INVALID']);
    expect((await w.session('wren', 'POST', `/changes/${id}/reject`)).status).toBe(409);
    expect(w.mutations()).toBe(1);
    const rows = await w.h.storage.queryAudit({ limit: 200 });
    expect(rows.find((a) => a.action === 'tool' && a.target === id)).toMatchObject({
      name: 'create_synonym_group',
      userId: 'wren',
      sessionId: 'ses-wren',
      outcome: 'ok',
    });
  });

  it('answers 404 to anybody without the writes group and the scope, administrators and the owner too', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    for (const who of ['nina', 'adam', 'olga']) {
      expect((await w.session(who, 'GET', '/changes')).body.items, who).toEqual([]);
      expect((await w.session(who, 'GET', `/changes/${id}`)).status, who).toBe(404);
      expect((await w.session(who, 'POST', `/changes/${id}/approve`)).status, who).toBe(404);
      expect((await w.session(who, 'POST', `/changes/${id}/reject`)).status, who).toBe(404);
    }
    expect((await w.api('adam', 'GET', `/changes/${id}`)).status).toBe(404);
    expect((await w.h.storage.getChange(id))?.status).toBe('pending');
    expect(w.mutations()).toBe(0);
  });

  it('takes a decision from a panel session only', async () => {
    const w = await world();
    await w.enable();
    // The owner is a writer here: even their admin device token cannot decide.
    await w.api('olga', 'POST', '/grants', { workspaceId: 'ws_shop', userId: 'olga', groups: GROUPS });
    const { change_id: id } = await w.propose('wren');
    expect((await w.api('olga', 'GET', `/changes/${id}`)).status).toBe(200);
    for (const action of ['approve', 'reject']) {
      expect((await w.api('olga', 'POST', `/changes/${id}/${action}`)).status).toBe(403);
    }
    expect(w.mutations()).toBe(0);
  });

  it('asks for a recent sign-in to approve, not to reject', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    w.h.clock.advance(11 * 60_000);
    const r = await w.session('wren', 'POST', `/changes/${id}/approve`);
    expect([r.status, r.body.error.code]).toEqual([403, 'LB_ADMIN_REAUTH_REQUIRED']);
    const rejected = await w.session('wren', 'POST', `/changes/${id}/reject`);
    expect(rejected.body).toMatchObject({ status: 'rejected', decidedByName: 'wren' });
    expect(w.mutations()).toBe(0);
  });

  it('needs somebody else under second-person', async () => {
    const w = await world();
    await w.enable('second-person');
    const { change_id: id } = await w.propose('wren');
    expect((await w.session('wren', 'GET', `/changes/${id}`)).body).toMatchObject({
      canApprove: false,
      canReject: true,
      blockedReason: 'second-person',
    });
    expect((await w.session('wren', 'POST', `/changes/${id}/approve`)).status).toBe(409);
    expect(w.mutations()).toBe(0);
    const done = await w.session('rory', 'POST', `/changes/${id}/approve`);
    expect(done.body.status).toBe('applied');
  });

  it.each([
    [
      'loses the writes group',
      async (h: Harness) => h.storage.updateGrant('gr_shop_wren', { groups: ['core'] }, noAudit()),
    ],
    ['is disabled', async (h: Harness) => h.storage.updateUser('wren', { disabledAt: 1 }, noAudit())],
  ])('only lets the change be rejected when the requester %s', async (_name, take) => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    await take(w.h);
    expect((await w.session('rory', 'GET', `/changes/${id}`)).body).toMatchObject({
      canApprove: false,
      canReject: true,
      blockedReason: 'access',
    });
    expect((await w.session('rory', 'POST', `/changes/${id}/approve`)).status).toBe(409);
    expect(w.mutations()).toBe(0);
    expect((await w.session('rory', 'POST', `/changes/${id}/reject`)).body.status).toBe('rejected');
  });

  it('refuses an expired change', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    w.h.clock.advance(CHANGE_TTL_MS + 1);
    // A fresh sign-in: the change is what expired.
    await w.h.storage.touchSession('ses-rory', w.h.clock.now(), 0);
    expect((await w.session('rory', 'GET', `/changes/${id}`)).body).toMatchObject({
      status: 'expired',
      canApprove: false,
      canReject: false,
      blockedReason: 'expired',
    });
    expect((await w.session('rory', 'POST', `/changes/${id}/reject`)).status).toBe(409);
  });

  it('answers 429 at the hourly limit and says what became of a failed write', async () => {
    const w = await world({ writesPerHour: 1 });
    await w.enable();
    const first = await w.propose('wren');
    const second = await w.propose('wren', { type: 'equivalent', terms: ['lamp', 'lantern'] });
    w.fake.admin.nextFault = 'reject';
    const failed = await w.session('wren', 'POST', `/changes/${first.change_id}/approve`);
    expect(failed.status).toBe(200);
    expect(failed.body.status).toBe('failed');
    expect(failed.body.change.status).toBe('failed');
    const limited = await w.session('wren', 'POST', `/changes/${second.change_id}/approve`);
    expect([limited.status, limited.body.error.code]).toEqual([429, 'LB_WRITE_LIMIT']);
    expect((await w.h.storage.getChange(second.change_id))?.status).toBe('pending');
  });
});
