// SPDX-License-Identifier: Apache-2.0
// P6-07 and the self-service half of P6-04 (ADR-0019): the admin API's connected apps, OAuth clients and the dynamic
// registration switch, and the panel screens on top of them. Connections are made directly in storage (a code exchange
// is the protocol agent's job); every write is checked through what storage holds afterwards.

import { sha256Hex } from '@livesearch-bridge/auth';
import { CORE_TOOLS, createLogger, webCryptoRandom } from '@livesearch-bridge/core';
import type { OAuthClientRow, Role, SessionRow, UserRow } from '@livesearch-bridge/storage';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { pageProblems } from '../../admin-ui/test/scan.ts';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import type { AppEnv } from '../src/env.ts';
import { adminRoutes } from '../src/index.ts';
import { type Harness, HOST, makeHarness, noAudit } from './harness.ts';

const ORIGIN = `http://${HOST}`;
const HOSTILE = `<script>alert(1)</script>"'&`;
const CSRF = 'c'.repeat(43);
const CIMD_ID = 'https://client.example.test/oauth/metadata.json';
const DCR_ID = 'lbc_AAAAAAAAAAAAAAAAAAAAAA';
const DAY = 86_400_000;

let harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});

interface Who {
  readonly id: string;
  readonly cookie: string;
  /** An admin-scope device token (owners and admins only). */
  readonly token?: string;
}

async function world() {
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
  let n = 0;
  async function person(id: string, role: Role, name = id): Promise<Who> {
    const now = h.clock.now();
    await h.storage.createUser(
      { id, email: `${id}@example.test`, name, role, disabledAt: null, createdAt: now },
      noAudit(),
    );
    const secret = `${String(++n).padStart(2, '0')}${'s'.repeat(41)}`;
    await h.storage.createSession(
      {
        id: `ses-${id}`,
        userId: id,
        hash: await sha256Hex(secret),
        csrf: CSRF,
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
    const token = role === 'member' ? undefined : await h.addUser(id, role, 'admin');
    return { id, cookie: `lb_session=${secret}`, ...(token === undefined ? {} : { token }) };
  }
  const owner = await person('owner', 'owner', 'Olga');
  const admin = await person('adm', 'admin', 'Adam');
  const member = await person('mem', 'member', 'Mia');
  const other = await person('mem2', 'member', 'Max');
  const ws = await h.addWorkspace('outdoor', 'mem');

  const client = (id: string, kind: 'cimd' | 'dcr', name: string | null): OAuthClientRow => ({
    id,
    kind,
    name,
    redirectUris: ['https://client.example.test/callback'],
    authMethod: kind === 'dcr' ? 'client_secret_basic' : 'none',
    secretHash: kind === 'dcr' ? 'f'.repeat(64) : null,
    createdAt: h.clock.now(),
    updatedAt: h.clock.now(),
    lastUsedAt: null,
    grantTypes: ['authorization_code', 'refresh_token'],
    approvedAt: null,
  });
  await h.storage.registerOAuthClient(client(DCR_ID, 'dcr', HOSTILE), 1000, noAudit());
  await h.storage.registerOAuthClient(client(CIMD_ID, 'cimd', 'Client App'), 1000, noAudit());

  let tokens = 0;
  /** A live connection of `userId` through `clientId` to the workspace, made as a code exchange makes it. */
  async function connect(userId: string, clientId = CIMD_ID, clientName: string | null = 'Client App') {
    const now = h.clock.now();
    const id = `con-${userId}-${++tokens}`;
    const tok = (kind: 'access' | 'refresh') => ({
      id: `${id}-${kind}`,
      connectionId: id,
      kind,
      prefix: `p${String(tokens).padStart(3, '0')}${kind === 'access' ? 'aaaa' : 'rrrr'}`,
      hash: (kind === 'access' ? 'a' : 'b').repeat(64),
      createdAt: now,
      expiresAt: now + (kind === 'access' ? 3_600_000 : 30 * DAY),
      rotatedAt: null,
      replacedBy: null,
      graceBy: null,
      revokedAt: null,
    });
    const result = await h.storage.exchangeOAuthCode({
      connection: {
        id,
        userId,
        clientId,
        workspaceId: ws.id,
        clientName,
        createdAt: now,
        lastUsedAt: null,
        expiresAt: now + 90 * DAY,
        revokedAt: null,
        revokedReason: null,
        codeHash: null,
      },
      access: tok('access'),
      refresh: tok('refresh'),
      cap: 10,
      now,
      audit: noAudit().audit,
    });
    expect(result).toEqual({ ok: true });
    h.clock.advance(1000);
    return id;
  }

  const get = (path: string, w: Who) => h.request(path, { headers: { cookie: w.cookie } });
  const post = (path: string, form: Record<string, string>, w: Who) => {
    const body = new URLSearchParams({ _csrf: CSRF, ...form });
    return h.request(path, {
      method: 'POST',
      headers: {
        cookie: w.cookie,
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
      },
      body: body.toString(),
    });
  };
  /** The admin API with a device token. */
  const api = (method: string, path: string, w: Who, body?: unknown) =>
    h.request(`/admin/v1${path}`, {
      method,
      token: w.token as string,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  const auditNames = async (): Promise<string[]> =>
    (await h.storage.queryAudit({ action: 'admin', limit: 1000 })).map((r) => r.name);
  return { h, ws, owner, admin, member, other, connect, get, post, api, auditNames };
}

const flashOf = (res: Response): string | null => {
  const line = res.headers.getSetCookie().find((l) => l.startsWith('lb_flash='));
  return line === undefined ? null : (line.split(';')[0]?.slice('lb_flash='.length) ?? null);
};

describe('admin API: connected apps', () => {
  it('lists every connection to an owner, members and the admin themself to an admin, never a token', async () => {
    const w = await world();
    const mine = await w.connect('mem');
    const owners = await w.connect('owner');
    const admins = await w.connect('adm');
    const ids = async (who: typeof w.owner, query = '') => {
      const res = await w.api('GET', `/connections${query}`, who);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: Array<{ id: string }> };
      return body.items.map((i) => i.id).sort();
    };
    expect(await ids(w.owner)).toEqual([admins, mine, owners].sort());
    expect(await ids(w.admin)).toEqual([admins, mine].sort());
    expect(await ids(w.owner, '?userId=mem')).toEqual([mine]);
    const text = await (await w.api('GET', '/connections', w.owner)).text();
    expect(text).not.toMatch(/a{64}|b{64}|f{64}|prefix|hash/);
    // Revoked ones only with state=all.
    await w.api('DELETE', `/connections/${mine}`, w.owner);
    expect(await ids(w.owner, '?userId=mem')).toEqual([]);
    expect(await ids(w.owner, '?userId=mem&state=all')).toEqual([mine]);
    // Strict input.
    expect((await w.api('GET', '/connections?nope=1', w.owner)).status).toBe(400);
  });

  it('lets an admin disconnect a member, never an owner or another admin', async () => {
    const w = await world();
    const mine = await w.connect('mem');
    const owners = await w.connect('owner');
    const before = await w.h.storage.getOAuthConnection(owners);
    expect((await w.api('DELETE', `/connections/${owners}`, w.admin)).status).toBe(403);
    expect(await w.h.storage.getOAuthConnection(owners)).toEqual(before);
    expect((await w.api('DELETE', `/connections/${mine}`, w.admin)).status).toBe(204);
    const row = await w.h.storage.getOAuthConnection(mine);
    expect([row?.revokedReason, row?.revokedAt !== null]).toEqual(['admin', true]);
    expect(await w.auditNames()).toContain('oauth.connection.revoke');
    // Its tokens no longer work: they are revoked with it.
    const found = await w.h.storage.findOAuthToken('p001aaaa');
    expect(found?.token.revokedAt).not.toBeNull();
    expect((await w.api('DELETE', '/connections/nope', w.owner)).status).toBe(404);
  });

  it('serves a person their own connections in the panel only, and another person’s id is not found', async () => {
    const w = await world();
    const mine = await w.connect('mem');
    const theirs = await w.connect('mem2');
    // A device token never reaches the self-service routes.
    expect((await w.api('GET', '/me/connections', w.owner)).status).toBe(403);
    const page = await w.get('/admin/connections', w.member);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Client App');
    expect(html).toContain('(from client.example.test)');
    expect(html).toContain(`/admin/connections/${mine}/revoke`);
    expect(html).not.toContain(theirs);
    // Revoking someone else's connection: 404 through the API, so the panel says it no longer exists.
    const other = await w.post(`/admin/connections/${theirs}/revoke`, { confirm: 'yes' }, w.member);
    expect([other.status, flashOf(other)]).toEqual([303, 'not_found']);
    expect((await w.h.storage.getOAuthConnection(theirs))?.revokedAt).toBeNull();
    // Without the confirmation nothing happens.
    const unconfirmed = await w.post(`/admin/connections/${mine}/revoke`, {}, w.member);
    expect(unconfirmed.status).toBe(303);
    expect((await w.h.storage.getOAuthConnection(mine))?.revokedAt).toBeNull();
    const ok = await w.post(`/admin/connections/${mine}/revoke`, { confirm: 'yes' }, w.member);
    expect([ok.status, flashOf(ok)]).toEqual([303, 'revoked']);
    expect((await w.h.storage.getOAuthConnection(mine))?.revokedReason).toBe('user');
    // The list now shows no live connection.
    expect(await (await w.get('/admin/connections', w.member)).text()).toContain('No app is connected.');
  });
});

describe('admin API: OAuth clients and the registration switch', () => {
  it('lists clients with their live connections and never a secret', async () => {
    const w = await world();
    await w.connect('mem');
    await w.connect('mem2');
    const res = await w.api('GET', '/oauth/clients', w.admin);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('f'.repeat(64));
    expect(text).not.toMatch(/secretHash|clientSecret|"secret"/);
    const body = JSON.parse(text) as { items: Array<{ id: string; kind: string; liveConnections: number }> };
    expect(body.items.map((i) => [i.id, i.kind, i.liveConnections])).toEqual([
      [CIMD_ID, 'cimd', 2],
      [DCR_ID, 'dcr', 0],
    ]);
    const dcr = (await (await w.api('GET', '/oauth/clients?kind=dcr', w.admin)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(dcr.items.map((i) => i.id)).toEqual([DCR_ID]);
    // Paging through ids that are URLs.
    const first = (await (await w.api('GET', '/oauth/clients?limit=1', w.admin)).json()) as {
      items: Array<{ id: string }>;
      next: string;
    };
    expect(first.items.map((i) => i.id)).toEqual([CIMD_ID]);
    const second = (await (
      await w.api('GET', `/oauth/clients?limit=1&cursor=${first.next}`, w.admin)
    ).json()) as { items: Array<{ id: string }> };
    expect(second.items.map((i) => i.id)).toEqual([DCR_ID]);
  });

  it('deletes a client and its connections for an owner only', async () => {
    const w = await world();
    const a = await w.connect('mem');
    const query = `/oauth/clients?id=${encodeURIComponent(CIMD_ID)}`;
    expect((await w.api('DELETE', query, w.admin)).status).toBe(403);
    expect(await w.h.storage.getOAuthClient(CIMD_ID)).toBeDefined();
    expect((await w.api('DELETE', query, w.owner)).status).toBe(204);
    expect(await w.h.storage.getOAuthClient(CIMD_ID)).toBeUndefined();
    expect(await w.h.storage.getOAuthConnection(a)).toBeUndefined();
    expect(await w.auditNames()).toContain('oauth.client.delete');
    expect((await w.api('DELETE', query, w.owner)).status).toBe(404);
    expect((await w.api('DELETE', '/oauth/clients', w.owner)).status).toBe(400);
  });

  it('approves a pending registered client for an owner only, with a recent sign-in, audited', async () => {
    const w = await world();
    await w.h.storage.registerOAuthClient(
      {
        id: 'lbc_PPPPPPPPPPPPPPPPPPPPPP',
        kind: 'dcr',
        name: 'Pending app',
        redirectUris: ['https://client.example.test/cb'],
        authMethod: 'none',
        secretHash: null,
        createdAt: w.h.clock.now(),
        updatedAt: w.h.clock.now(),
        lastUsedAt: null,
        grantTypes: ['authorization_code', 'refresh_token'],
        approvedAt: null,
      },
      1000,
      noAudit(),
    );
    const settings = async () =>
      ((await (await w.api('GET', '/oauth/settings', w.admin)).json()) as { pendingClients: number })
        .pendingClients;
    // The fixture's own registered client is pending too.
    expect(await settings()).toBe(2);
    const pending = (await (await w.api('GET', '/oauth/clients?state=pending', w.admin)).json()) as {
      items: Array<{ id: string; pending: boolean; approvedAt: number | null }>;
    };
    expect(pending.items.map((i) => [i.id, i.pending])).toEqual([
      [DCR_ID, true],
      ['lbc_PPPPPPPPPPPPPPPPPPPPPP', true],
    ]);
    const query = '/oauth/clients/approve?id=lbc_PPPPPPPPPPPPPPPPPPPPPP';
    expect((await w.api('POST', query, w.admin)).status).toBe(403);
    expect((await w.api('POST', query, w.owner)).status).toBe(204);
    expect((await w.h.storage.getOAuthClient('lbc_PPPPPPPPPPPPPPPPPPPPPP'))?.approvedAt).toBe(
      w.h.clock.now(),
    );
    expect(await settings()).toBe(1);
    expect(await w.auditNames()).toContain('oauth.client.approve');
    // A client metadata document needs no approval and is not a registered client.
    expect(
      (await w.api('POST', `/oauth/clients/approve?id=${encodeURIComponent(CIMD_ID)}`, w.owner)).status,
    ).toBe(404);
    expect((await w.api('POST', '/oauth/clients/approve?id=lbc_nothing', w.owner)).status).toBe(404);
    // Through the panel: asks for a recent sign-in.
    w.h.clock.advance(11 * 60_000);
    const late = await w.post('/admin/oauth/clients/approve', { confirm: 'yes', id: DCR_ID }, w.owner);
    expect(late.headers.get('location')).toMatch(/^\/auth\/reauth/);
    expect((await w.h.storage.getOAuthClient(DCR_ID))?.approvedAt).toBeNull();
  });

  it('opens and closes dynamic registration for an owner, audited', async () => {
    const w = await world();
    const read = async (who: typeof w.owner) =>
      (await (await w.api('GET', '/oauth/settings', who)).json()) as Record<string, unknown>;
    expect(await read(w.admin)).toEqual({ enabled: false, metadataHosts: [], dcr: false, pendingClients: 1 });
    expect((await w.api('PUT', '/oauth/settings', w.admin, { dcr: true })).status).toBe(403);
    expect(await w.h.storage.getSetting('oauth.dcr')).toBeUndefined();
    expect((await w.api('PUT', '/oauth/settings', w.owner, { dcr: true, extra: 1 })).status).toBe(400);
    const on = await w.api('PUT', '/oauth/settings', w.owner, { dcr: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ enabled: false, metadataHosts: [], dcr: true, pendingClients: 1 });
    expect(await w.h.storage.getSetting('oauth.dcr')).toBe('on');
    expect((await w.api('PUT', '/oauth/settings', w.owner, { dcr: false })).status).toBe(200);
    expect(await w.h.storage.getSetting('oauth.dcr')).toBe('off');
    expect(await w.auditNames()).toEqual(expect.arrayContaining(['oauth.dcr.enable', 'oauth.dcr.disable']));
  });

  it('shows the configured OAuth settings read-only', async () => {
    const w = await world();
    const app = adminRoutes({
      storage: w.h.storage,
      ring: w.h.ring,
      fetch: async () => new Response(null, { status: 500 }),
      clock: w.h.clock,
      random: webCryptoRandom,
      logger: createLogger({ level: 'error', sink: () => {} }),
      tools: CORE_TOOLS,
      oauth: { enabled: true, metadataHosts: ['claude.ai'] },
    });
    const owner = await w.h.storage.getUser('owner');
    // Mounted like the host mounts it: the principal is set by a middleware in front.
    const host = new Hono<AppEnv>()
      .use('*', async (c, next) => {
        c.set('principal', {
          user: owner as UserRow,
          via: 'session',
          session: (await w.h.storage.getSession('ses-owner')) as SessionRow,
        });
        c.set('requestId', 'req-1');
        await next();
      })
      .route('/admin/v1', app);
    const res = await host.request('/admin/v1/oauth/settings');
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      metadataHosts: ['claude.ai'],
      dcr: false,
      pendingClients: 1,
    });
  });

  it('asks a panel session for a recent sign-in before the switch or a delete', async () => {
    const w = await world();
    w.h.clock.advance(11 * 60_000);
    const res = await w.post('/admin/oauth/settings', { dcr: 'on' }, w.owner);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/^\/auth\/reauth\?next=%2Fadmin%2Foauth/);
    expect(await w.h.storage.getSetting('oauth.dcr')).toBeUndefined();
    const del = await w.post('/admin/oauth/clients/delete', { confirm: 'yes', id: CIMD_ID }, w.owner);
    expect(del.headers.get('location')).toMatch(/^\/auth\/reauth/);
    expect(await w.h.storage.getOAuthClient(CIMD_ID)).toBeDefined();
  });
});

describe('the OAuth screen', () => {
  it('renders for owners and admins with hostile client names escaped, and refuses members', async () => {
    const w = await world();
    await w.connect('mem', DCR_ID, HOSTILE);
    await w.connect('owner');
    for (const who of [w.owner, w.admin]) {
      for (const path of ['/admin/oauth', '/admin/oauth?state=all&user=mem', '/admin/connections']) {
        const res = await w.get(path, who);
        expect(res.status, `${who.id} ${path}`).toBe(200);
        const page = await res.text();
        expect(pageProblems(page), path).toEqual([]);
        expect(page).not.toContain('<script>alert');
        expect(page).toContain('name="_csrf"');
      }
    }
    const ownerPage = await (await w.get('/admin/oauth', w.owner)).text();
    expect(ownerPage).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(ownerPage).toContain('Open dynamic registration');
    expect(ownerPage).toContain('/admin/oauth/clients/delete');
    expect(ownerPage).toContain('href="/admin/audit?tool=oauth.*"');
    const adminPage = await (await w.get('/admin/oauth', w.admin)).text();
    expect(adminPage).not.toContain('Open dynamic registration');
    expect(adminPage).not.toContain('/admin/oauth/clients/delete');
    // An admin does not see the owner's connection; the owner does.
    expect((ownerPage.match(/\/admin\/oauth\/connections\/[^/]+\/revoke/g) ?? []).length).toBe(2);
    expect((adminPage.match(/\/admin\/oauth\/connections\/[^/]+\/revoke/g) ?? []).length).toBe(1);
    expect((await w.get('/admin/oauth', w.member)).status).toBe(403);
    const forged = await w.post('/admin/oauth/settings', { dcr: 'on' }, w.admin);
    expect(forged.status).toBe(403);
    expect(await w.h.storage.getSetting('oauth.dcr')).toBeUndefined();
  });

  it('switches registration, disconnects and deletes through forms', async () => {
    const w = await world();
    const a = await w.connect('mem');
    const on = await w.post('/admin/oauth/settings', { dcr: 'on' }, w.owner);
    expect([on.status, flashOf(on)]).toEqual([303, 'saved']);
    expect(await w.h.storage.getSetting('oauth.dcr')).toBe('on');
    expect(await (await w.get('/admin/oauth', w.owner)).text()).toContain('Close dynamic registration');
    const bad = await w.post('/admin/oauth/settings', { dcr: 'maybe' }, w.owner);
    expect(flashOf(bad)).toBe('invalid');
    const revoked = await w.post(
      `/admin/oauth/connections/${a}/revoke`,
      { confirm: 'yes', user: 'mem' },
      w.admin,
    );
    expect([revoked.status, revoked.headers.get('location'), flashOf(revoked)]).toEqual([
      303,
      '/admin/oauth?user=mem',
      'revoked',
    ]);
    expect((await w.h.storage.getOAuthConnection(a))?.revokedReason).toBe('admin');
    const listed = await (await w.get('/admin/oauth', w.owner)).text();
    expect(listed).toContain('badge-error">awaiting approval');
    expect(listed).toContain('/admin/oauth/clients/approve');
    const approved = await w.post('/admin/oauth/clients/approve', { confirm: 'yes', id: DCR_ID }, w.owner);
    expect([approved.status, flashOf(approved)]).toEqual([303, 'approved']);
    expect((await w.h.storage.getOAuthClient(DCR_ID))?.approvedAt).not.toBeNull();
    expect(await (await w.get('/admin/oauth', w.owner)).text()).not.toContain(
      'badge-error">awaiting approval',
    );
    const deleted = await w.post('/admin/oauth/clients/delete', { confirm: 'yes', id: DCR_ID }, w.owner);
    expect([deleted.status, flashOf(deleted)]).toEqual([303, 'deleted']);
    expect(await w.h.storage.getOAuthClient(DCR_ID)).toBeUndefined();
  });
});

describe('the audit log under a name prefix', () => {
  it('returns only the OAuth rows, and refuses name together with namePrefix', async () => {
    const w = await world();
    await w.api('PUT', '/oauth/settings', w.owner, { dcr: true });
    await w.api('POST', '/users', w.owner, { name: 'Somebody', role: 'member' });
    const res = await w.api('GET', '/audit?namePrefix=oauth.', w.owner);
    const names = ((await res.json()) as { items: Array<{ name: string }> }).items.map((i) => i.name);
    expect(names).toEqual(['oauth.dcr.enable']);
    expect((await w.api('GET', '/audit?namePrefix=oauth.&name=x', w.owner)).status).toBe(400);
    const viewer = await (await w.get('/admin/audit?tool=oauth.*', w.owner)).text();
    expect(viewer).toContain('oauth.dcr.enable');
    expect(viewer).not.toContain('admin: user.create');
  });
});
