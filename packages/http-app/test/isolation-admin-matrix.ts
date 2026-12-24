// SPDX-License-Identifier: Apache-2.0
// P3-14: the admin API against every role. The list of endpoints comes from the route table (the same one the OpenAPI
// document is built from) and from the routes the app actually registers, so a new endpoint fails the coverage test
// until it has a sample here, and then runs through the whole matrix.
import { seal, sealAdminKeyPair } from '@livesearch-bridge/auth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminTestKeys, FAKE_ADMIN_API_KEY } from '../../core/test/harness/index.ts';
import { adminOpenApi } from '../src/index.ts';
import { noAudit, type Target, type TargetHarness } from './common.ts';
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
        access: (def.description.split('Access:')[1] ?? '').trim().split(/\.(?: |$)/)[0] ?? '',
        status,
      });
    }
  }
  return ops;
}
const ALL_OPS = operations();
// Operations with their own credential (the bootstrap secret) are not behind a device token, so the token matrix below
// does not apply to them; their own describe block at the end covers them.
const PUBLIC_OPS = ALL_OPS.filter((o) => o.access.startsWith('bootstrap secret'));
const OPS = ALL_OPS.filter((o) => !PUBLIC_OPS.includes(o));

// Every operation needs an admin-scope token, which only an owner or admin can hold (ADR-0014). 'any' operations
// check no further role; 'admin' operations check the role again.
// 'me' operations are for a signed-in panel session of any role; a device token is refused (ADR-0017).
type Category = 'any' | 'admin' | 'me';
function categoryOf(op: Op): Category {
  if (op.access.startsWith('any role, with a panel session')) return 'me';
  if (op.access.startsWith('any role') || op.access === 'any authenticated caller') return 'any';
  if (op.access.startsWith('owner or admin') || op.access === 'owner') return 'admin';
  throw new Error(`${op.id}: access "${op.access}" has no rule in the isolation matrix. Add one.`);
}

/** What a route needs to be called: the user it is about, the body, the query. */
interface Sample {
  readonly params?: (subject: string) => Record<string, string>;
  readonly body?: unknown;
  readonly query?: string;
  /** The answer to an administrator with a device token, when it is not the success status. */
  readonly expected?: number;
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
/** The OAuth client every seeded connection goes through (a client metadata document URL, ADR-0019). */
const CIMD_CLIENT = 'https://client.example.test/oauth/metadata.json';
const DCR_CLIENT = 'lbc_MMMMMMMMMMMMMMMMMMMMMM';
/** One sample per operation id. `subject` is the user id the route is about (users, tokens). */
export const SAMPLES: Record<string, Sample> = {
  getMe: {},
  getOpenApi: {},
  queryAudit: { query: '?limit=5' },
  getUsage: {},
  getToolUsage: {},
  getUserUsage: {},
  getMyUsage: {},
  exportConfig: {},
  importConfig: {
    body: {
      document: {
        format: 'livesearch-bridge-scopes',
        version: 1,
        scopes: [{ name: 'imported-scope', config: SCOPE_CONFIG, credential: 'cred-imported' }],
        credentials: [{ name: 'cred-imported', kind: 'storefront-key', key: 'lb-test-key-extra-0011' }],
      },
    },
  },
  listChanges: {},
  // A change is visible only to people with the writes group and its scope, administrators included (ADR-0021).
  getChange: { params: () => ({ id: 'chg-none' }), expected: 404 },
  approveChange: { params: () => ({ id: 'chg-none' }) },
  rejectChange: { params: () => ({ id: 'chg-none' }) },
  listUsers: {},
  createUser: { body: { name: 'New Person', role: 'member' } },
  getUser: { params: (u) => ({ id: u }) },
  updateUser: { params: (u) => ({ id: u }), body: { name: 'Renamed' } },
  deleteUser: { params: (u) => ({ id: u }) },
  listTokens: { params: (u) => ({ id: u }) },
  createToken: { params: (u) => ({ id: u }), body: { name: 'laptop' } },
  listAllTokens: { query: '?limit=5' },
  revokeAllTokens: { params: (u) => ({ id: u }) },
  revokeToken: { params: (u) => ({ id: `tok-${u}` }) },
  listCredentials: {},
  createCredential: { body: { name: 'extra-cred', key: 'lb-test-key-extra-0009' } },
  getCredential: { params: () => ({ id: 'cr-north' }) },
  deleteCredential: { params: () => ({ id: 'cr-unused' }) },
  setCredentialKey: { params: () => ({ id: 'cr-north' }), body: { key: 'lb-test-key-extra-0010' } },
  testCredential: { params: () => ({ id: 'cr-north' }) },
  // Admin key pairs (ADR-0020): `$PEM` is replaced by a generated test key when the request is made.
  createAdminCredential: {
    body: {
      name: 'admin-extra',
      apiKey: 'lb-test-admin-key-0009',
      privateKey: '$PEM',
      gateway: 'production',
    },
  },
  setAdminCredentialKey: {
    params: () => ({ id: 'ac-north' }),
    body: { apiKey: 'lb-test-admin-key-0010', privateKey: '$PEM' },
  },
  testAdminCredential: { params: () => ({ id: 'ac-north' }), body: { scope: 'north-a' } },
  deleteAdminCredential: { params: () => ({ id: 'ac-spare' }) },
  attachScopeAdminCredential: { params: () => ({ id: 'sc-north-a' }), body: { credentialId: 'ac-north' } },
  detachScopeAdminCredential: { params: () => ({ id: 'sc-north-a' }) },
  listScopes: {},
  createScope: { body: { name: 'extra-scope', config: SCOPE_CONFIG, credentialId: 'cr-north' } },
  getScope: { params: () => ({ id: 'sc-north-a' }) },
  updateScope: { params: () => ({ id: 'sc-north-a' }), body: { config: SCOPE_CONFIG } },
  testScope: { params: () => ({ id: 'sc-north-a' }) },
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
  listUserSessions: { params: (u) => ({ id: u }) },
  revokeSession: { params: (u) => ({ id: `ses-${u}` }) },
  listUserIdentities: { params: (u) => ({ id: u }) },
  deleteIdentity: { params: (u) => ({ id: `idn-${u}` }) },
  createSetupCode: { body: { userId: 'admin' } },
  listMySessions: {},
  revokeMySession: { params: (u) => ({ id: `ses-${u}` }) },
  listMyGrants: {},
  listMyTokens: {},
  createMyToken: { body: { name: 'laptop' } },
  revokeMyToken: { params: (u) => ({ id: `tok-${u}` }) },
  listMyScopes: {},
  createMyScope: { body: { name: 'mine', config: SCOPE_CONFIG, key: 'lb-test-key-mine-0011' } },
  updateMyScope: { params: () => ({ id: 'ms-memberb' }), body: { config: SCOPE_CONFIG } },
  setMyScopeKey: { params: () => ({ id: 'ms-memberb' }), body: { key: 'lb-test-key-mine-0012' } },
  testMyScope: { params: () => ({ id: 'ms-memberb' }) },
  deleteMyScope: { params: () => ({ id: 'ms-memberb' }) },
  listUserMemberScopes: { params: (u) => ({ id: u }) },
  deleteMemberScope: { params: () => ({ id: 'ms-memberb' }) },
  listMyConnections: {},
  revokeMyConnection: { params: (u) => ({ id: `con-${u}` }) },
  listConnections: { query: '?limit=5' },
  revokeConnection: { params: (u) => ({ id: `con-${u}` }) },
  listOAuthClients: { query: '?limit=5' },
  deleteOAuthClient: { query: `?id=${encodeURIComponent(CIMD_CLIENT)}` },
  approveOAuthClient: { query: `?id=${DCR_CLIENT}` },
  getOAuthSettings: {},
  updateOAuthSettings: { body: { dcr: true } },
  listMonitors: {},
  createMonitor: {
    body: {
      workspaceId: 'id-ws-north',
      scope: 'north-a',
      name: 'extra monitor',
      interval: '1h',
      queries: [{ phrase: 'tent' }],
    },
  },
  getMonitor: { params: () => ({ id: 'mon-north' }) },
  updateMonitor: { params: () => ({ id: 'mon-north' }), body: { name: 'Renamed' } },
  deleteMonitor: { params: () => ({ id: 'mon-north' }) },
  listMonitorRuns: { params: () => ({ id: 'mon-north' }) },
  rotateMonitorWebhookSecret: { params: () => ({ id: 'mon-north' }) },
};

const fill = (template: string, params: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (_m, k: string) => encodeURIComponent(params[k] ?? ''));

/** The P3-14 admin API matrix against one target: the in-process app (`serve`) or the built Worker. */
export function defineAdminIsolationMatrix(target: Target): void {
  describe(`${target.name}: P3-14 admin API`, () => {
    let w: World;
    async function freshWorld(): Promise<World> {
      const world = await seedWorld(await target.make());
      await world.setGrant('membera', 'ws-north', 'full');
      await world.setGrant('memberb', 'ws-south', 'full');
      const now = world.h.clock.now();
      await world.h.storage.createMemberScope(
        {
          id: 'ms-memberb',
          userId: 'memberb',
          name: 'personal',
          config: JSON.stringify({ ...SCOPE_CONFIG }),
          sealed: await seal(world.h.ring, 'member-scope', 'ms-memberb', 'lb-test-key-personal-0013'),
          hint: '0013',
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        noAudit(),
      );
      await world.h.storage.monitors.create(
        {
          id: 'mon-north',
          workspaceId: 'id-ws-north',
          scopeId: 'sc-north-a',
          scopeName: 'north-a',
          name: 'north monitor',
          intervalMinutes: 60,
          input: JSON.stringify({ queries: [{ phrase: 'tent', expect_skus: [] }] }),
          rules: '{}',
          enabled: true,
          pausedReason: null,
          webhookHost: 'hooks.example.com',
          sealed: await seal(
            world.h.ring,
            'monitor-webhook',
            'mon-north',
            JSON.stringify({ url: 'https://hooks.example.com/x', secret: 'whsec_test' }),
          ),
          revision: 1,
          inputRevision: 1,
          state: '{"queries":[]}',
          lastStatus: null,
          lastRunAt: null,
          nextRunAt: now,
          createdBy: 'owner',
          createdAt: now,
          updatedAt: now,
        },
        noAudit().audit,
        { perWorkspace: 20, total: 100 },
      );
      // Two admin key pairs (one attached to nothing, one spare to delete), sealed like the API seals them.
      const pem = (await adminTestKeys()).privatePem;
      for (const id of ['ac-north', 'ac-spare']) {
        await world.h.storage.createCredential(
          {
            id,
            name: id,
            kind: 'admin-key-pair',
            gateway: 'production',
            sealed: await sealAdminKeyPair(world.h.ring, id, { apiKey: FAKE_ADMIN_API_KEY, privateKey: pem }),
            hint: FAKE_ADMIN_API_KEY.slice(-4),
            status: 'unknown',
            statusCode: null,
            checkedAt: null,
            createdAt: now,
            updatedAt: now,
          },
          noAudit(),
        );
      }
      for (const user of ['memberb', 'admin', 'owner']) {
        await world.h.storage.createSession(
          {
            id: `ses-${user}`,
            userId: user,
            hash: `${user}`.padEnd(64, '0'),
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
        await world.h.storage.bindIdentity(
          { id: `idn-${user}`, userId: user, provider: 'github', subject: `sub-${user}`, createdAt: now },
          noAudit(),
        );
      }
      // One OAuth connection (a connected app) per user, through one client (ADR-0019).
      await world.h.storage.registerOAuthClient(
        {
          id: CIMD_CLIENT,
          kind: 'cimd',
          name: 'Client App',
          redirectUris: ['https://client.example.test/callback'],
          authMethod: 'none',
          secretHash: null,
          createdAt: now,
          updatedAt: now,
          lastUsedAt: null,
          grantTypes: ['authorization_code', 'refresh_token'],
          approvedAt: null,
        },
        1000,
        noAudit(),
      );
      // A registered client awaiting approval.
      await world.h.storage.registerOAuthClient(
        {
          id: DCR_CLIENT,
          kind: 'dcr',
          name: 'Pending App',
          redirectUris: ['https://client.example.test/callback'],
          authMethod: 'none',
          secretHash: null,
          createdAt: now,
          updatedAt: now,
          lastUsedAt: null,
          grantTypes: ['authorization_code', 'refresh_token'],
          approvedAt: null,
        },
        1000,
        noAudit(),
      );
      for (const [i, user] of ['memberb', 'admin', 'owner'].entries()) {
        const token = (kind: 'access' | 'refresh') => ({
          id: `ot-${user}-${kind}`,
          connectionId: `con-${user}`,
          kind,
          prefix: `${kind === 'access' ? 'a' : 'r'}${String(i).padStart(7, '0')}`,
          hash: `${i}`.padEnd(64, kind === 'access' ? 'a' : 'b'),
          createdAt: now,
          expiresAt: now + 3_600_000,
          rotatedAt: null,
          replacedBy: null,
          graceBy: null,
          revokedAt: null,
        });
        const result = await world.h.storage.exchangeOAuthCode({
          connection: {
            id: `con-${user}`,
            userId: user,
            clientId: CIMD_CLIENT,
            workspaceId: 'id-ws-north',
            clientName: 'Client App',
            createdAt: now,
            lastUsedAt: null,
            expiresAt: now + 90 * 86_400_000,
            revokedAt: null,
            revokedReason: null,
            codeHash: null,
          },
          access: token('access'),
          refresh: token('refresh'),
          cap: 10,
          now,
          audit: noAudit().audit,
        });
        if (!result.ok) throw new Error(`seeding a connection failed: ${result.reason}`);
      }
      return world;
    }

    async function api(
      world: World,
      who: string | { raw: string } | { mcp: string } | undefined,
      op: Op,
      subject = 'memberb',
    ): Promise<{ status: number; text: string; headers: Headers }> {
      const sample = SAMPLES[op.id] as Sample;
      // A name is that user's admin token when they can hold one, otherwise their only (`mcp`) token.
      const token =
        who === undefined
          ? undefined
          : typeof who === 'string'
            ? ((world.adminTokens.get(who) ?? world.tokens.get(who)) as string)
            : 'mcp' in who
              ? (world.tokens.get(who.mcp) as string)
              : who.raw;
      const body =
        sample.body === undefined
          ? undefined
          : JSON.stringify(sample.body).replace('"$PEM"', JSON.stringify((await adminTestKeys()).privatePem));
      const res = await world.h.request(
        `/admin/v1${fill(op.template, sample.params?.(subject) ?? {})}${sample.query ?? ''}`,
        {
          method: op.method,
          ...(token === undefined ? {} : { token }),
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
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
        // The harness has no bootstrap secret, so that route must not exist; it is documented all the same.
        expect(PUBLIC_OPS.map((o) => o.id)).toEqual(['bootstrap']);
        // A Worker keeps its app inside the runtime: the route table can only be read where the app is in this process.
        // The built Worker is checked by the matrix itself, which calls every documented operation.
        if (w.h.app === undefined) return;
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

      const callers: Array<[string, string | { raw: string } | { mcp: string } | undefined]> = [
        ['no token', undefined],
        ['garbage token', { raw: 'lbt_garbage_notatoken' }],
        ['disabled user', 'disabled'],
        ['revoked token', 'revoked'],
        ['expired token', 'expired'],
        // The tokens of agent configurations never reach the admin API, whoever owns them.
        ['mcp token of a member', { mcp: 'membera' }],
        ['mcp token of an admin', { mcp: 'admin' }],
        ['mcp token of the owner', { mcp: 'owner' }],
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
      // A member can hold no admin-scope token, so the admin API is closed to them whatever they try. Nothing changes.
      beforeAll(async () => {
        w = await freshWorld();
      });
      afterAll(() => w.h.close());

      it.each(OPS.map((o) => [`${o.method} ${o.template}`, o] as const))(
        'cannot call %s with their only (mcp) token: 401, nothing changes',
        async (_l, op) => {
          const before = [await auditCount(w), await tokenState(w)];
          for (const who of ['membera', 'memberb']) {
            const res = await api(w, who, op, who);
            expect(res.status).toBe(401);
            expect(JSON.parse(res.text).error.code).toBe('unauthorized');
          }
          expect([await auditCount(w), await tokenState(w)]).toEqual(before);
        },
      );

      it('loses the admin API the moment an admin is demoted or disabled (admin tokens revoked in the same batch)', async () => {
        for (const change of [{ role: 'member' }, { disabled: true }]) {
          const world = await freshWorld();
          try {
            const op = OPS.find((o) => o.id === 'listUsers') as Op;
            expect((await api(world, 'admin', op)).status).toBe(200);
            const patched = await world.h.request('/admin/v1/users/admin', {
              method: 'PATCH',
              token: world.adminTokens.get('owner') as string,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(change),
            });
            expect(patched.status).toBe(200);
            expect((await api(world, 'admin', op)).status).toBe(401);
            const rows = await world.h.storage.listTokens('admin');
            expect(rows.filter((t) => t.scope === 'admin').every((t) => t.revokedAt !== null)).toBe(true);
            expect(rows.filter((t) => t.scope === 'mcp').every((t) => t.revokedAt === null)).toBe(true);
          } finally {
            await world.h.close();
          }
        }
      });

      it('cannot create an admin token for themselves or anyone: they have no way in, and an admin refuses it', async () => {
        const res = await w.h.request('/admin/v1/users/membera/tokens', {
          method: 'POST',
          token: w.adminTokens.get('admin') as string,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'sneaky', scope: 'admin' }),
        });
        expect(res.status).toBe(400);
        expect((await w.h.storage.listTokens('membera')).filter((t) => t.scope === 'admin')).toEqual([]);
        const ok = await w.h.request('/admin/v1/users/membera/tokens', {
          method: 'POST',
          token: w.adminTokens.get('admin') as string,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'laptop' }),
        });
        expect(ok.status).toBe(201);
        expect(((await ok.json()) as { scope: string }).scope).toBe('mcp');
      });

      it('does not let an admin token reach /mcp', async () => {
        const res = await w.h.request('/mcp/ws-north', {
          method: 'POST',
          token: w.adminTokens.get('owner') as string,
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: '{}',
        });
        expect(res.status).toBe(401);
      });
    });

    describe('P3-14 admin API: admins and owners', () => {
      beforeAll(async () => {
        w = await freshWorld();
      });
      afterAll(() => w.h.close());

      const adminOps = OPS;
      // The subject of a role-sensitive route is a plain member, so no owner-only rule applies.
      it.each(
        adminOps.flatMap((o) =>
          ['admin', 'owner'].map((who) => [`${who} ${o.method} ${o.template}`, o, who] as const),
        ),
      )('%s succeeds (a device token is refused on panel-only routes)', async (_l, op, who) => {
        // Reads share the world; a change gets a world of its own, so one test cannot spoil the next.
        const world = op.method === 'GET' ? w : await freshWorld();
        try {
          const res = await api(world, who, op, 'memberb');
          // The self-service routes are for panel sessions: a device token gets 403, even an owner's.
          const ownerOnly = op.access === 'owner' && who !== 'owner';
          const expected = SAMPLES[op.id]?.expected ?? op.status;
          expect(res.status, res.text).toBe(categoryOf(op) === 'me' || ownerOnly ? 403 : expected);
        } finally {
          if (world !== w) await world.h.close();
        }
      });

      // P5-09: the owner boundary on every writer, generated from the route table. Every unsafe operation whose path
      // names a user's record (the user, their tokens, sessions, identities, personal scopes) is called by an admin
      // against the owner: it must be refused and must leave the owner's records as they were.
      const userWriters = OPS.filter((o) => {
        if (o.method === 'GET' || categoryOf(o) !== 'admin') return false;
        const params = SAMPLES[o.id]?.params?.('SUBJECT') ?? {};
        return Object.values(params).some((v) => v.includes('SUBJECT'));
      });
      it('finds the user-targeted writers in the route table', () => {
        expect(userWriters.map((o) => o.id).sort()).toEqual(
          expect.arrayContaining([
            'updateUser',
            'deleteUser',
            'createToken',
            'revokeAllTokens',
            'revokeToken',
            'revokeConnection',
          ]),
        );
      });
      it.each(userWriters.map((o) => [`${o.method} ${o.template}`, o] as const))(
        'an admin is refused %s on the owner and changes nothing',
        async (_l, op) => {
          const world = await freshWorld();
          try {
            const snapshot = async (): Promise<string> =>
              JSON.stringify([
                await world.h.storage.getUser('owner'),
                await world.h.storage.listTokens('owner'),
                await world.h.storage.listSessions('owner', 0),
                await world.h.storage.listIdentities('owner'),
                await world.h.storage.getOAuthConnection('con-owner'),
              ]);
            const before = await snapshot();
            const res = await api(world, 'admin', op, 'owner');
            expect([403, 404], `${op.id}: ${res.text}`).toContain(res.status);
            expect(await snapshot()).toBe(before);
          } finally {
            await world.h.close();
          }
        },
      );

      it('keeps the owner-only rules: an admin cannot create, change, disable or delete an owner or admin', async () => {
        const as = (id: string, subject: string, body?: unknown, method = 'PATCH', path = '/users') =>
          w.h.request(`/admin/v1${path}${method === 'POST' ? '' : `/${subject}`}`, {
            method,
            token: w.adminTokens.get(id) as string,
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
          w.h.request(`/admin/v1/users/${user}/tokens`, { token: w.adminTokens.get('admin') as string });
        expect((await tokensOf('memberb')).status).toBe(200);
        expect((await tokensOf('owner')).status).toBe(403);
        const revokeAll = (user: string) =>
          w.h.request(`/admin/v1/users/${user}/tokens/revoke-all`, {
            method: 'POST',
            token: w.adminTokens.get('admin') as string,
          });
        expect((await revokeAll('owner')).status).toBe(403);
        expect((await w.h.storage.listTokens('owner')).every((t) => t.revokedAt === null)).toBe(true);
      });

      it('never demotes, disables or deletes the last owner, not even for an owner', async () => {
        const owner = w.adminTokens.get('owner') as string;
        const patch = (body: unknown) =>
          w.h.request('/admin/v1/users/owner', {
            method: 'PATCH',
            token: owner,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
        expect((await patch({ role: 'admin' })).status).toBe(409);
        expect((await patch({ disabled: true })).status).toBe(409);
        expect((await w.h.request('/admin/v1/users/owner', { method: 'DELETE', token: owner })).status).toBe(
          409,
        );
        expect((await w.h.storage.getUser('owner'))?.role).toBe('owner');
      });

      it('never returns a key, a sealed value, a token hash or a token after creation', async () => {
        const owner = w.adminTokens.get('owner') as string;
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
        for (const secret of [
          ...Object.values(KEYS),
          ...sealed,
          ...hashes,
          ...[...w.tokens.values()],
          ...[...w.adminTokens.values()],
          fresh,
        ]) {
          expect(dump).not.toContain(secret);
        }
        expect(dump).toContain('…0001'); // the hint is there; the key is not
      });
    });

    describe('P3-14 admin API: the bootstrap route (ADR-0016)', () => {
      const SECRET = `bootstrap-${crypto.randomUUID()}-${crypto.randomUUID()}`;
      // The import variant (P4-08) is another body of the same route; it must be as closed as the owner variant.
      const call = (
        world: World,
        headers: Record<string, string>,
        token?: string,
        body: unknown = undefined,
      ) =>
        world.h.request('/admin/v1/bootstrap', {
          method: 'POST',
          ...(token === undefined ? {} : { token }),
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body ?? { owner: { name: 'Second Owner' } }),
        });
      const importBody = { import: { format: 'livesearch-bridge-transfer', version: 1 } };

      it('is registered only when the host passes a secret, and not behind the token middleware', async () => {
        const without = await target.make();
        const withSecret = await target.make({ bootstrapSecret: SECRET });
        try {
          const has = (h: TargetHarness) => h.app?.routes.some((r) => r.path === '/admin/v1/bootstrap');
          if (without.app !== undefined) {
            expect(has(without)).toBe(false);
            expect(has(withSecret)).toBe(true);
          }
          // Without a secret the path is just another admin path: 401 without a token.
          expect((await without.request('/admin/v1/bootstrap', { method: 'POST' })).status).toBe(401);
        } finally {
          await without.close();
          await withSecret.close();
        }
      });

      it('answers 409 to every caller, with or without the right secret, once users exist, and writes nothing', async () => {
        const world = await seedWorld(await target.make({ bootstrapSecret: SECRET }));
        try {
          const before = [
            await auditCount(world),
            await tokenState(world),
            (await world.h.storage.listUsers()).length,
          ];
          const callers: Array<string | undefined> = [
            undefined,
            world.adminTokens.get('owner'),
            world.adminTokens.get('admin'),
            world.tokens.get('membera'),
          ];
          for (const token of callers) {
            for (const headers of [
              {},
              { 'lb-bootstrap-secret': SECRET },
              { 'lb-bootstrap-secret': 'wrong' },
            ]) {
              expect((await call(world, headers, token)).status).toBe(409);
              expect(
                (await call(world, { ...headers, 'lb-transfer-key': 'x'.repeat(43) }, token, importBody))
                  .status,
              ).toBe(409);
            }
          }
          expect([
            await auditCount(world),
            await tokenState(world),
            (await world.h.storage.listUsers()).length,
          ]).toEqual(before);
        } finally {
          await world.h.close();
        }
      });
    });
  });
}
