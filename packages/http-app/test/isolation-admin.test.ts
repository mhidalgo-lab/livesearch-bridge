// SPDX-License-Identifier: Apache-2.0
// P3-14: the admin API against every role. The list of endpoints comes from the route table (the same one the OpenAPI
// document is built from) and from the routes the app actually registers, so a new endpoint fails the coverage test
// until it has a sample here, and then runs through the whole matrix.
import { FailureThrottle } from '@livesearch-bridge/auth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminOpenApi, createTokenBucketLimiter } from '../src/index.ts';
import { makeHarness } from './harness.ts';
import { KEYS, seedWorld, type World } from './isolation-world.ts';

interface Op {
  readonly method: string;
  /** OpenAPI path, `/users/{id}`. */
  readonly template: string;
  readonly id: string;
  readonly access: string;
  readonly status: number;
}

function operations(): Op[] {
  const doc = adminOpenApi() as {
    paths: Record<
      string,
      Record<string, { operationId: string; description: string; responses: Record<string, unknown> }>
    >;
  };
  const ops: Op[] = [];
  for (const [template, methods] of Object.entries(doc.paths)) {
    for (const [method, def] of Object.entries(methods)) {
      const status =
        Object.keys(def.responses)
          .map(Number)
          .find((s) => s >= 200 && s < 300) ?? 200;
      ops.push({
        method: method.toUpperCase(),
        template,
        id: def.operationId,
        access: def.description.split('Access:')[1]?.trim().replace(/\.$/, '') ?? '',
        status,
      });
    }
  }
  return ops;
}
const OPS = operations();

type Category = 'any' | 'self' | 'admin';
function categoryOf(op: Op): Category {
  if (op.access === 'any role' || op.access === 'any authenticated caller') return 'any';
  if (op.access.includes('members: own tokens') || op.access.includes('anyone for themselves')) return 'self';
  if (op.access.startsWith('owner or admin')) return 'admin';
  throw new Error(`${op.id}: access "${op.access}" has no rule in the isolation matrix. Add one.`);
}

/** What a route needs to be called: the user it is about, the body, the query. */
interface Sample {
  readonly params?: (subject: string) => Record<string, string>;
  readonly body?: unknown;
  readonly query?: string;
}
const SCOPE_CONFIG = {
  api: 'catalog-service',
  environment: 'production',
  environmentId: 'lb-test-0000-env',
  websiteCode: 'base',
  storeCode: 'main_website_store',
  storeViewCode: 'default',
  customerGroup: '0',
};
/** One sample per operation id. `subject` is the user id the route is about (users, tokens). */
const SAMPLES: Record<string, Sample> = {
  getMe: {},
  getOpenApi: {},
  queryAudit: { query: '?limit=5' },
  listUsers: {},
  createUser: { body: { name: 'New Person', role: 'member' } },
  getUser: { params: (u) => ({ id: u }) },
  updateUser: { params: (u) => ({ id: u }), body: { name: 'Renamed' } },
  deleteUser: { params: (u) => ({ id: u }) },
  listTokens: { params: (u) => ({ id: u }) },
  createToken: { params: (u) => ({ id: u }), body: { name: 'laptop' } },
  revokeAllTokens: { params: (u) => ({ id: u }) },
  revokeToken: { params: (u) => ({ id: `tok-${u}` }) },
  listCredentials: {},
  createCredential: { body: { name: 'extra-cred', key: 'lb-test-key-extra-0009' } },
  getCredential: { params: () => ({ id: 'cr-north' }) },
  deleteCredential: { params: () => ({ id: 'cr-unused' }) },
  setCredentialKey: { params: () => ({ id: 'cr-north' }), body: { key: 'lb-test-key-extra-0010' } },
  testCredential: { params: () => ({ id: 'cr-north' }) },
  listScopes: {},
  createScope: { body: { name: 'extra-scope', config: SCOPE_CONFIG, credentialId: 'cr-north' } },
  getScope: { params: () => ({ id: 'sc-north-a' }) },
  updateScope: { params: () => ({ id: 'sc-north-a' }), body: { config: SCOPE_CONFIG } },
  deleteScope: { params: () => ({ id: 'sc-spare-d' }) },
  listWorkspaces: {},
  createWorkspace: { body: { name: 'extra-ws' } },
  getWorkspace: { params: () => ({ id: 'id-ws-north' }) },
  updateWorkspace: { params: () => ({ id: 'id-ws-north' }), body: { callBudget: 5 } },
  deleteWorkspace: { params: () => ({ id: 'id-ws-open' }) },
  setWorkspaceScopes: { params: () => ({ id: 'id-ws-north' }), body: { scopes: ['north-a'] } },
  listGrants: {},
  createGrant: { body: { workspaceId: 'id-ws-south', userId: 'membera' } },
  getGrant: { params: () => ({ id: 'gr-membera-ws-north' }) },
  updateGrant: { params: () => ({ id: 'gr-membera-ws-north' }), body: { callBudget: 5 } },
  deleteGrant: { params: () => ({ id: 'gr-membera-ws-north' }) },
};

const fill = (template: string, params: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (_m, k: string) => encodeURIComponent(params[k] ?? ''));

let w: World;
async function freshWorld(): Promise<World> {
  const h = await makeHarness({
    admin: true,
    throttle: new FailureThrottle({ limit: 1_000_000 }),
    rateLimiter: createTokenBucketLimiter({
      perMinute: { token: 100_000, user: 100_000, credential: 100_000 },
    }),
  });
  const world = await seedWorld(h);
  await world.setGrant('membera', 'ws-north', 'full');
  await world.setGrant('memberb', 'ws-south', 'full');
  return world;
}

async function api(
  world: World,
  who: string | { raw: string } | undefined,
  op: Op,
  subject = 'memberb',
): Promise<{ status: number; text: string; headers: Headers }> {
  const sample = SAMPLES[op.id] as Sample;
  const token =
    who === undefined ? undefined : typeof who === 'string' ? (world.tokens.get(who) as string) : who.raw;
  const res = await world.h.request(
    `/admin/v1${fill(op.template, sample.params?.(subject) ?? {})}${sample.query ?? ''}`,
    {
      method: op.method,
      ...(token === undefined ? {} : { token }),
      ...(sample.body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(sample.body) }),
    },
  );
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const auditCount = async (world: World): Promise<number> =>
  (await world.h.storage.queryAudit({ limit: 1000 })).length;
const tokenState = async (world: World): Promise<string> =>
  JSON.stringify((await world.h.storage.listTokens()).map((t) => [t.id, t.revokedAt]));

describe('P3-14 admin API: the route table is covered', () => {
  beforeAll(async () => {
    w = await freshWorld();
  });
  afterAll(() => w.h.close());
  it('has a rule and a sample for every documented operation', () => {
    expect(OPS.length).toBeGreaterThan(30);
    for (const op of OPS) {
      expect(() => categoryOf(op)).not.toThrow();
      expect(SAMPLES[op.id], `${op.id} needs an entry in SAMPLES`).toBeDefined();
    }
    expect(Object.keys(SAMPLES).filter((id) => !OPS.some((o) => o.id === id))).toEqual([]);
  });

  it('documents every route the app registers under /admin/v1 (no undocumented endpoint)', () => {
    const registered = new Set(
      w.h.app.routes
        .filter((r) => r.path.startsWith('/admin/v1/') && r.method !== 'ALL')
        .map((r) => `${r.method} ${r.path.slice('/admin/v1'.length)}`),
    );
    const documented = new Set(OPS.map((o) => `${o.method} ${o.template.replace(/\{(\w+)\}/g, ':$1')}`));
    expect([...registered].filter((r) => !documented.has(r))).toEqual([]);
    expect([...documented].filter((d) => !registered.has(d))).toEqual([]);
  });
});

describe('P3-14 admin API: no valid token, no answer', () => {
  beforeAll(async () => {
    w = await freshWorld();
  });
  afterAll(() => w.h.close());

  const callers: Array<[string, string | { raw: string } | undefined]> = [
    ['no token', undefined],
    ['garbage token', { raw: 'lbt_garbage_notatoken' }],
    ['disabled user', 'disabled'],
    ['revoked token', 'revoked'],
    ['expired token', 'expired'],
  ];
  const cases = OPS.flatMap((op) =>
    callers.map(([label, who]) => [`${label} / ${op.method} ${op.template}`, op, who] as const),
  );

  it.each(cases)('%s is 401 and changes nothing', async (_label, op, who) => {
    const before = [await auditCount(w), await tokenState(w), (await w.h.storage.listUsers()).length];
    const res = await api(w, who, op);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(JSON.parse(res.text)).toEqual({
      error: { code: 'unauthorized', message: 'Authentication required.' },
    });
    expect([await auditCount(w), await tokenState(w), (await w.h.storage.listUsers()).length]).toEqual(
      before,
    );
  });

  it('also answers 401, not 404, to an unknown admin path', async () => {
    const res = await w.h.request('/admin/v1/nothing-here');
    expect(res.status).toBe(401);
  });
});

describe('P3-14 admin API: a member', () => {
  // Everything but "works on themselves" must leave the data alone (checked), so one world serves them all.
  beforeAll(async () => {
    w = await freshWorld();
  });
  afterAll(() => w.h.close());

  const adminOps = OPS.filter((o) => categoryOf(o) === 'admin');
  it.each(adminOps.map((o) => [`${o.method} ${o.template}`, o] as const))(
    'cannot call %s (403, nothing changes)',
    async (_l, op) => {
      const before = [await auditCount(w), await tokenState(w)];
      for (const who of ['membera', 'memberb']) {
        const res = await api(w, who, op, 'membera');
        expect(res.status).toBe(403);
        expect(JSON.parse(res.text).error.code).toBe('LB_ADMIN_FORBIDDEN');
      }
      expect([await auditCount(w), await tokenState(w)]).toEqual(before);
    },
  );

  const anyOps = OPS.filter((o) => categoryOf(o) === 'any');
  it.each(anyOps.map((o) => [`${o.method} ${o.template}`, o] as const))('may call %s', async (_l, op) => {
    expect((await api(w, 'membera', op)).status).toBe(200);
  });

  const selfOps = OPS.filter((o) => categoryOf(o) === 'self');
  describe.each(selfOps.map((o) => [`${o.method} ${o.template}`, o] as const))('%s', (_l, op) => {
    it('works on themselves', async () => {
      const own = await freshWorld();
      try {
        const res = await api(own, 'membera', op, 'membera');
        expect(res.status, res.text).toBe(op.status);
      } finally {
        await own.h.close();
      }
    });
    it.each(['memberb', 'admin', 'owner', 'nobody-at-all'])(
      'is 403 about %s, the same answer whether or not they exist',
      async (subject) => {
        const before = await tokenState(w);
        const res = await api(w, 'membera', op, subject);
        expect(res.status).toBe(403);
        expect(JSON.parse(res.text).error.code).toBe('LB_ADMIN_FORBIDDEN');
        expect(await tokenState(w)).toBe(before);
      },
    );
  });

  it('sees only their own workspaces in /me and only their own tokens', async () => {
    const meA = JSON.parse((await api(w, 'membera', OPS.find((o) => o.id === 'getMe') as Op)).text);
    const meB = JSON.parse((await api(w, 'memberb', OPS.find((o) => o.id === 'getMe') as Op)).text);
    expect(meA.workspaces).toEqual(['ws-north']);
    expect(meB.workspaces).toEqual(['ws-south']);
    expect(meA.user.id).toBe('membera');
    const listTokens = OPS.find((o) => o.id === 'listTokens') as Op;
    const own = JSON.parse((await api(w, 'membera', listTokens, 'membera')).text);
    expect(own.items.map((t: { userId: string }) => t.userId)).toEqual(['membera']);
  });

  it('cannot use the token of someone else after trying to revoke it', async () => {
    const revoke = OPS.find((o) => o.id === 'revokeToken') as Op;
    expect((await api(w, 'membera', revoke, 'memberb')).status).toBe(403);
    const me = OPS.find((o) => o.id === 'getMe') as Op;
    expect((await api(w, 'memberb', me)).status).toBe(200);
  });
});

describe('P3-14 admin API: admins and owners', () => {
  beforeAll(async () => {
    w = await freshWorld();
  });
  afterAll(() => w.h.close());

  const adminOps = OPS.filter((o) => categoryOf(o) !== 'any');
  // The subject of a role-sensitive route is a plain member, so no owner-only rule applies.
  it.each(
    adminOps.flatMap((o) =>
      ['admin', 'owner'].map((who) => [`${who} ${o.method} ${o.template}`, o, who] as const),
    ),
  )('%s succeeds', async (_l, op, who) => {
    // Reads share the world; a change gets a world of its own, so one test cannot spoil the next.
    const world = op.method === 'GET' ? w : await freshWorld();
    try {
      const res = await api(world, who, op, 'memberb');
      expect(res.status, res.text).toBe(op.status);
    } finally {
      if (world !== w) await world.h.close();
    }
  });

  it('keeps the owner-only rules: an admin cannot create, change, disable or delete an owner or admin', async () => {
    const as = (id: string, subject: string, body?: unknown, method = 'PATCH', path = '/users') =>
      w.h.request(`/admin/v1${path}${method === 'POST' ? '' : `/${subject}`}`, {
        method,
        token: w.tokens.get(id) as string,
        ...(body === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
    const results = await Promise.all([
      as('admin', '', { name: 'Boss', role: 'admin' }, 'POST'),
      as('admin', '', { name: 'Boss', role: 'owner' }, 'POST'),
      as('admin', 'owner', { name: 'x' }),
      as('admin', 'owner', { disabled: true }),
      as('admin', 'admin', { name: 'x' }),
      as('admin', 'memberb', { role: 'admin' }),
      as('admin', 'memberb', { role: 'owner' }),
      as('admin', 'owner', undefined, 'DELETE'),
      as('admin', 'admin', undefined, 'DELETE'),
    ]);
    expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403, 403, 403]);
    // The admin can manage members, and the tokens of members but not of an owner.
    expect((await as('admin', 'memberb', { name: 'Fine' })).status).toBe(200);
    const tokensOf = (user: string) =>
      w.h.request(`/admin/v1/users/${user}/tokens`, { token: w.tokens.get('admin') as string });
    expect((await tokensOf('memberb')).status).toBe(200);
    expect((await tokensOf('owner')).status).toBe(403);
    const revokeAll = (user: string) =>
      w.h.request(`/admin/v1/users/${user}/tokens/revoke-all`, {
        method: 'POST',
        token: w.tokens.get('admin') as string,
      });
    expect((await revokeAll('owner')).status).toBe(403);
    expect((await w.h.storage.listTokens('owner')).every((t) => t.revokedAt === null)).toBe(true);
  });

  it('never demotes, disables or deletes the last owner, not even for an owner', async () => {
    const owner = w.tokens.get('owner') as string;
    const patch = (body: unknown) =>
      w.h.request('/admin/v1/users/owner', {
        method: 'PATCH',
        token: owner,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await patch({ role: 'admin' })).status).toBe(409);
    expect((await patch({ disabled: true })).status).toBe(409);
    expect((await w.h.request('/admin/v1/users/owner', { method: 'DELETE', token: owner })).status).toBe(409);
    expect((await w.h.storage.getUser('owner'))?.role).toBe('owner');
  });

  it('never returns a key, a sealed value, a token hash or a token after creation', async () => {
    const owner = w.tokens.get('owner') as string;
    const created = await w.h.request('/admin/v1/users/memberb/tokens', {
      method: 'POST',
      token: owner,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'fresh' }),
    });
    const fresh = (JSON.parse(await created.text()) as { token: string }).token;
    const sealed = (await w.h.storage.listCredentials()).map((c) => c.sealed);
    const hashes = (await w.h.storage.listTokens()).map((t) => t.hash);
    let dump = '';
    for (const op of OPS.filter((o) => o.method === 'GET'))
      dump += (await api(w, 'owner', op, 'memberb')).text;
    for (const secret of [...Object.values(KEYS), ...sealed, ...hashes, ...[...w.tokens.values()], fresh]) {
      expect(dump).not.toContain(secret);
    }
    expect(dump).toContain('…0001'); // the hint is there; the key is not
  });
});
