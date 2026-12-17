// SPDX-License-Identifier: Apache-2.0
// OAuth access tokens in the isolation matrix (P3-14, ADR-0019): a token reaches its own user's own workspace and
// nothing else. Generated: every OAuth token x every workspace, and every route of the admin API, from the route table.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from './harness.ts';
import { Browser, connectClient, mcpList, type OAuthWorld, oauthWorld } from './oauth-helpers.ts';

interface IsoWorld {
  readonly w: OAuthWorld;
  /** Access tokens by `{user}/{workspace}`. */
  readonly tokens: Map<string, string>;
}

const USERS = ['ann', 'bob'] as const;
const WORKSPACES = ['shop', 'north', 'south'] as const;

let iso: IsoWorld;
const harnesses: Harness[] = [];

beforeAll(async () => {
  // The failure throttle would turn the many refusals below into 429s; it has its own tests.
  const w = await oauthWorld({}, { throttle: { fail: () => 0 } }, harnesses);
  await w.h.addUser('bob', 'member');
  await w.h.addWorkspace('north', 'ann');
  await w.h.addWorkspace('south', 'bob');
  await w.h.storage.createGrant(
    {
      id: 'gr_north_bob',
      workspaceId: 'ws_north',
      userId: 'bob',
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
      createdAt: w.h.clock.now(),
    },
    auditRow(w.h),
  );
  const tokens = new Map<string, string>();
  // ann connects shop and north; then the fake provider's account is rebound to bob, who connects north and south
  // from a fresh browser.
  for (const ws of ['shop', 'north']) {
    tokens.set(
      `ann/${ws}`,
      (await connectClient(w, { resource: `http://localhost:8787/mcp/${ws}` })).access_token,
    );
  }
  await w.h.storage.deleteIdentity('idn-ann', auditRow(w.h));
  await w.h.storage.bindIdentity(
    { id: 'idn-bob', userId: 'bob', provider: 'github', subject: '4242', createdAt: w.h.clock.now() },
    auditRow(w.h),
  );
  const asBob: OAuthWorld = { ...w, b: new Browser(w.h) };
  for (const ws of ['north', 'south']) {
    tokens.set(
      `bob/${ws}`,
      (await connectClient(asBob, { resource: `http://localhost:8787/mcp/${ws}` })).access_token,
    );
  }
  iso = { w, tokens };
});

afterAll(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
});

describe('OAuth isolation matrix', () => {
  const cases = [...USERS].flatMap((u) =>
    ['shop', 'north', 'south']
      .filter((bound) => !(u === 'ann' && bound === 'south') && !(u === 'bob' && bound === 'shop'))
      .flatMap((bound) =>
        WORKSPACES.map((target) => [`${u}'s token for ${bound} on ${target}`, u, bound, target]),
      ),
  ) as Array<[string, string, string, string]>;

  it.each(cases)('%s', async (_label, user, bound, target) => {
    const token = iso.tokens.get(`${user}/${bound}`) as string;
    const res = await mcpList(iso.w.h, target, token);
    expect(res.status).toBe(bound === target ? 200 : 401);
  });

  it('refuses every OAuth token on every admin API route, and changes nothing', async () => {
    const { h } = iso.w;
    const routes = (h.app.routes as Array<{ method: string; path: string }>)
      .filter((r) => r.path.startsWith('/admin/v1/') && r.method !== 'ALL')
      .map((r) => ({ method: r.method, path: r.path.replace(/:\w+/g, 'x') }));
    expect(routes.length).toBeGreaterThan(20);
    const before = (await h.storage.queryAudit({ limit: 1000 })).length;
    for (const token of iso.tokens.values()) {
      for (const r of routes) {
        const res = await h.request(r.path, {
          method: r.method,
          token,
          headers: { 'content-type': 'application/json' },
          ...(r.method === 'GET' || r.method === 'HEAD' ? {} : { body: '{}' }),
        });
        expect(res.status, `${r.method} ${r.path}`).toBe(401);
      }
    }
    expect((await h.storage.queryAudit({ limit: 1000 })).length).toBe(before);
  });

  it('registers no OAuth route beyond the documented ones', () => {
    const registered = new Set(
      (iso.w.h.app.routes as Array<{ method: string; path: string }>)
        .filter((r) => r.path.startsWith('/oauth') || r.path.startsWith('/.well-known'))
        .filter((r) => r.method !== 'ALL')
        .map((r) => `${r.method} ${r.path}`),
    );
    expect([...registered].sort()).toEqual(
      [
        'GET /.well-known/oauth-authorization-server',
        'GET /.well-known/oauth-protected-resource/mcp/:workspace',
        'GET /oauth/authorize',
        'POST /oauth/authorize',
        'POST /oauth/register',
        'POST /oauth/revoke',
        'POST /oauth/token',
      ].sort(),
    );
  });
});

function auditRow(h: Harness) {
  return {
    audit: {
      at: h.clock.now(),
      requestId: 'test',
      userId: null,
      tokenId: null,
      workspaceId: null,
      scopes: [],
      action: 'admin' as const,
      name: 'test',
      target: null,
      argNames: [],
      upstreamRequests: 0,
      durationMs: 0,
      outcome: 'ok',
      keyFingerprint: null,
    },
  };
}
