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
import {
  authorizeQuery,
  Browser,
  CLIENT_ID,
  FakeClientHost,
  formFields,
  pkce,
  REDIRECT,
  RESOURCE,
  tokenRequest,
} from './oauth-helpers.ts';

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

async function world(options: Parameters<typeof makeHarness>[0] = {}, env: Record<string, string> = {}) {
  const gh = new FakeGitHub();
  const fake = new FakeLiveSearch({ admin: { writable: true } });
  const h = await makeHarness({
    admin: true,
    fake,
    identityEnv: {
      LB_PUBLIC_URL: ORIGIN,
      LB_GITHUB_CLIENT_ID: 'gh-client-id',
      LB_GITHUB_CLIENT_SECRET: gh.clientSecret,
      LB_PANEL_TOKEN_SIGNIN: 'on',
      ...env,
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
    await signIn(id);
  }

  let signIns = 0;
  const sessionIds = new Map<string, string>();
  /** A session from an identity provider; a first `writes` or `admin` grant ends the ones before it. */
  async function signIn(id: string): Promise<void> {
    const n = ++signIns;
    sessionIds.set(id, `ses-${id}-${n}`);
    const secret = `${id}-${n}-`.padEnd(43, 's');
    const now = h.clock.now();
    await h.storage.createSession(
      {
        id: `ses-${id}-${n}`,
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

  /** The tool names a given device token reaches. */
  async function toolsOf(token: string): Promise<string[]> {
    const res = await h.request('/mcp/shop', {
      method: 'POST',
      token,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const text = await res.text();
    const json = JSON.parse(text.slice(text.indexOf('{'))) as { result: { tools: { name: string }[] } };
    return json.result.tools.map((t) => t.name);
  }

  /** Replaces `who`'s panel session with one that came from a token sign-in. */
  async function signInWithToken(who: string, tokenId: string): Promise<void> {
    const secret = `${who}-token-`.padEnd(43, 's');
    const now = h.clock.now();
    await h.storage.createSession(
      {
        id: `tok-ses-${who}`,
        userId: who,
        hash: await sha256Hex(secret),
        csrf: who.padEnd(43, 'c'),
        provider: 'token',
        createdAt: now,
        lastSeenAt: now,
        authAt: now,
        expiresAt: now + 8 * 3_600_000,
        revokedAt: null,
        tokenId,
      },
      5,
      now,
      noAudit(),
    );
    secrets.set(who, secret);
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
  async function enable(
    writePolicy: 'requester' | 'requester-prompt' | 'second-person' = 'requester',
  ): Promise<void> {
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
    for (const id of ['wren', 'rory']) await signIn(id);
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
    secrets,
    signIn,
    sessionId: (who: string) => sessionIds.get(who) as string,
    signInWithToken,
    toolsOf,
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
    // A higher budget can bring back a write tool that a low one hid.
    await refused('PATCH', '/workspaces/ws_shop', { callBudget: 15 });
    expect((await w.api('adam', 'PATCH', '/workspaces/ws_shop', { dailyQuota: 900 })).status).toBe(200);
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
    await w.enable('requester-prompt');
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

  it('is not asked in the client under `requester`: the page decides', async () => {
    const w = await world();
    await w.enable();
    const { client, prompts } = await w.client('wren', { action: 'accept', content: { approve: true } });
    const r = await client.callTool({ name: 'create_synonym_group', arguments: NEW });
    expect(r.structuredContent).toMatchObject({ status: 'pending' });
    expect([prompts.length, w.mutations()]).toEqual([0, 0]);
  });

  it('writes nothing when declined', async () => {
    const w = await world();
    await w.enable('requester-prompt');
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
      sessionId: w.sessionId('wren'),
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
    await w.h.storage.touchSession(w.sessionId('rory'), w.h.clock.now(), 0);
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

describe('a person with writes or admin in a grant is managed by owners only', () => {
  const minted = async (w: Awaited<ReturnType<typeof world>>, who: string, userId: string) =>
    (await w.api(who, 'POST', `/users/${userId}/tokens`, { name: 'x' })) as {
      status: number;
      body: { id: string; token: string };
    };

  it('ends a token an administrator made before the grant, and keeps the one an owner made', async () => {
    const w = await world();
    const planted = await minted(w, 'adam', 'wren');
    expect(planted.status).toBe(201);
    const owners = await minted(w, 'olga', 'wren');
    await w.enable();
    expect((await w.h.storage.getToken(planted.body.id))?.revokedAt).not.toBeNull();
    // The owner who issued the other one may leave: it was theirs to give.
    await w.h.storage.updateUser('olga', { role: 'member' }, noAudit());
    expect(await w.toolsOf(owners.body.token)).toContain('create_synonym_group');
    expect(await w.toolNames('wren')).toContain('create_synonym_group');
  });

  it('nor lets a session of that token launder it into one of their own', async () => {
    const w = await world();
    await w.enable();
    const planted = await minted(w, 'olga', 'wren');
    // As if an administrator had issued it: the guards refuse that today, a restored database may hold one.
    await w.h.sql({
      sql: 'UPDATE device_tokens SET issued_by = ? WHERE id = ?',
      params: ['adam', planted.body.id],
    });
    // Only an owner or administrator can hold a session made from a token.
    await w.h.storage.updateUser('wren', { role: 'admin' }, noAudit());
    await w.signInWithToken('wren', planted.body.id);
    const own = await w.session('wren', 'POST', '/me/tokens', { name: 'mine' });
    expect(own.status).toBe(201);
    expect(await w.toolsOf(own.body.token)).not.toContain('create_synonym_group');
  });

  it('refuses an administrator every way to get at the person, and keeps the ways to take away', async () => {
    const w = await world();
    await w.enable();
    const before = await minted(w, 'olga', 'wren');
    await w.h.storage.bindIdentity(
      { id: 'idn-wren', userId: 'wren', provider: 'github', subject: '1', createdAt: 1 },
      noAudit(),
    );
    const statuses = [
      (await minted(w, 'adam', 'wren')).status,
      (await w.api('adam', 'PATCH', '/users/wren', { email: 'adam@example.test' })).status,
      (await w.api('adam', 'PATCH', '/users/wren', { role: 'admin' })).status,
      (await w.api('adam', 'DELETE', '/identities/idn-wren')).status,
    ];
    expect(statuses).toEqual([403, 403, 403, 403]);
    expect((await w.api('adam', 'PATCH', '/users/wren', { name: 'Wren W' })).status).toBe(200);
    expect((await w.api('adam', 'DELETE', `/tokens/${before.body.id}`)).status).toBe(204);
    expect((await w.api('adam', 'PATCH', '/users/wren', { disabled: true })).status).toBe(200);
    expect((await w.api('adam', 'PATCH', '/users/wren', { disabled: false })).status).toBe(403);
    expect((await w.api('olga', 'PATCH', '/users/wren', { disabled: false })).status).toBe(200);
    expect((await w.api('olga', 'DELETE', '/identities/idn-wren')).status).toBe(204);
  });

  it('holds in the write itself, for a grant given meanwhile', async () => {
    const w = await world();
    await w.enable();
    const row = {
      id: 'late',
      userId: 'wren',
      name: 'late',
      scope: 'mcp' as const,
      prefix: 'zzzzzzzz',
      hash: '0'.repeat(64),
      createdAt: 1,
      expiresAt: 9e15,
      lastUsedAt: null,
      revokedAt: null,
      issuedBy: 'adam',
    };
    await expect(w.h.storage.createToken(row, noAudit(), { unmanaged: true })).rejects.toThrow();
    await expect(
      w.h.storage.updateUser('wren', { email: 'x@example.test' }, noAudit(), { unmanaged: true }),
    ).rejects.toThrow();
  });
});

describe('who is a person at the panel', () => {
  it('refuses approval from a session that came from a token, and lets it reject', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    await w.h.storage.updateUser('wren', { role: 'admin' }, noAudit());
    const [token] = await w.h.storage.listTokens('wren');
    await w.signInWithToken('wren', token?.id as string);
    const seen = await w.session('wren', 'GET', `/changes/${id}`);
    expect(seen.body).toMatchObject({ canApprove: false, canReject: true, blockedReason: 'session' });
    const approved = await w.session('wren', 'POST', `/changes/${id}/approve`);
    expect([approved.status, w.mutations()]).toEqual([403, 0]);
    expect((await w.session('wren', 'POST', `/changes/${id}/reject`)).body.status).toBe('rejected');
  });

  it('needs the approver to have the tool of the change', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    await w.api('olga', 'PATCH', '/grants/gr_shop_wren', { tools: ['search_products'] });
    const seen = await w.session('wren', 'GET', `/changes/${id}`);
    expect(seen.body.blockedReason).toBe('access');
    expect((await w.session('wren', 'POST', `/changes/${id}/approve`)).status).toBe(409);
  });

  it('records the change id on the proposal, and blocks a change whose scope moved', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    const audit = await w.h.storage.queryAudit({ limit: 200 });
    expect(audit.find((a) => a.action === 'tool' && a.name === 'create_synonym_group')?.target).toBe(id);
    const before = (await w.session('wren', 'GET', `/changes/${id}`)).body;
    expect(before.storeView).toContain('data space ');
    const scope = (await w.api('olga', 'GET', '/scopes/sc_shop')).body;
    const moved = await w.api('olga', 'PATCH', '/scopes/sc_shop', {
      config: { ...scope.config, storeViewCode: 'other' },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const after = (await w.session('wren', 'GET', `/changes/${id}`)).body;
    expect(after).toMatchObject({ canApprove: false, blockedReason: 'scope-moved' });
    expect(after.storeView).not.toContain('other');
    expect((await w.session('wren', 'POST', `/changes/${id}/approve`)).status).toBe(409);
    expect((await w.session('wren', 'GET', '/changes')).body.items).toHaveLength(1);
  });

  it('keeps the offer and the target of a writing workspace with the owner, with a recent sign-in', async () => {
    const w = await world();
    await w.enable();
    for (const body of [{ tools: ['search_products'] }, { defaultScope: null }]) {
      const r = await w.api('adam', 'PATCH', '/workspaces/ws_shop', body);
      const unchanged = 'defaultScope' in body && r.status === 200;
      if (!unchanged) expect(r.status, JSON.stringify(r.body)).toBe(403);
    }
    expect((await w.api('adam', 'PATCH', '/workspaces/ws_shop', { disabled: true })).status).toBe(200);
    expect((await w.api('adam', 'PATCH', '/workspaces/ws_shop', { disabled: false })).status).toBe(403);
    expect((await w.api('adam', 'DELETE', '/workspaces/ws_shop')).status).toBe(403);
    w.h.clock.advance(11 * 60_000);
    const scope = (await w.api('olga', 'GET', '/scopes/sc_shop')).body;
    const r = await w.session('olga', 'PATCH', '/scopes/sc_shop', {
      config: { ...scope.config, storeViewCode: 'other' },
    });
    expect(r.body.error.code).toBe('LB_ADMIN_REAUTH_REQUIRED');
  });
});

describe('what a connected app consented to', () => {
  async function oauth() {
    const client = new FakeClientHost();
    const w = await world(
      { oauthFetch: client.fetch },
      { LB_OAUTH: 'on', LB_OAUTH_CLIENT_METADATA_HOSTS: 'client.example.test' },
    );
    /** Consents with `who`'s panel session; returns the page shown and the access token. */
    const connect = async (who: string) => {
      const b = new Browser(w.h);
      b.jar.set('lb_session', w.secrets.get(who) as string);
      const p = await pkce();
      const page = await b.go(authorizeQuery(p));
      expect(page.status).toBe(200);
      const html = await page.text();
      const answer = await b.post('/oauth/authorize', { ...formFields(html), decision: 'allow' });
      expect(answer.status).toBe(303);
      const code = new URL(answer.headers.get('location') as string).searchParams.get('code') as string;
      const res = await tokenRequest(w.h, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT,
        code_verifier: p.verifier,
        client_id: CLIENT_ID,
        resource: RESOURCE,
      });
      expect(res.status).toBe(200);
      return { html, token: ((await res.json()) as { access_token: string }).access_token };
    };
    return { w, connect };
  }

  it('gets no writes until the person consents to them', async () => {
    const { w, connect } = await oauth();
    const old = await connect('wren');
    await w.enable();
    // Whoever connected it before the person had `writes` may not have been them.
    expect((await w.h.request('/mcp/shop', { method: 'POST', token: old.token, body: '{}' })).status).toBe(
      401,
    );
    const policy = async (writePolicy: string) =>
      expect((await w.api('olga', 'PATCH', '/workspaces/ws_shop', { writePolicy })).status).toBe(200);
    await policy('off');
    const before = await connect('wren');
    expect(before.html).toContain('It cannot change anything');
    await policy('requester');
    expect(await w.toolsOf(before.token)).not.toContain('create_synonym_group');
    const after = await connect('wren');
    expect(after.html).toContain('Nothing is sent until the change is approved');
    expect(await w.toolsOf(after.token)).toContain('create_synonym_group');
  });

  it('says that the app can approve under requester-prompt', async () => {
    const { w, connect } = await oauth();
    await w.enable('requester-prompt');
    expect((await connect('wren')).html).toContain('can approve them itself');
  });

  it('gets no writes from a session that came from a token', async () => {
    const { w, connect } = await oauth();
    await w.enable();
    await w.h.storage.updateUser('wren', { role: 'admin' }, noAudit());
    const [token] = await w.h.storage.listTokens('wren');
    await w.signInWithToken('wren', token?.id as string);
    const out = await connect('wren');
    expect(out.html).toContain('It cannot change anything');
    expect(await w.toolsOf(out.token)).not.toContain('create_synonym_group');
  });
});

describe('the list of changes', () => {
  it('reads an application that never finished as unknown, in the list and on its own', async () => {
    const w = await world();
    await w.enable();
    const { change_id: id } = await w.propose('wren');
    await w.propose('wren', { type: 'one_way', anchor: 'lamp', terms: ['lantern'] });
    const { changeStore } = await import('@livesearch-bridge/storage');
    const store = changeStore(w.h.storage, () => ({ requestId: 'r', userId: 'wren', tokenId: null }));
    const claimed = await store.claim({
      id,
      by: 'wren',
      via: 'page',
      now: w.h.clock.now(),
      perHour: 10,
    });
    expect(claimed).toBe('ok');
    w.h.clock.advance(20 * 60_000);
    const list = await w.session('rory', 'GET', '/changes');
    const items = list.body.items as { id: string; status: string; requesterName: string }[];
    expect(items.map((c) => c.requesterName)).toEqual(['wren', 'wren']);
    expect(items.find((c) => c.id === id)?.status).toBe('unknown');
    expect((await w.session('rory', 'GET', `/changes/${id}`)).body.status).toBe('unknown');
  });
});
