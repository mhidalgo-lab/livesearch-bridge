// SPDX-License-Identifier: Apache-2.0
// Moving a database (P4-08): export from a local database, import through POST /admin/v1/bootstrap on an empty one.
import {
  generateTransferKey,
  open,
  sealedKid,
  sealTransfer,
  type TransferBundle,
} from '@livesearch-bridge/auth';
import { systemClock } from '@livesearch-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { exportBundle, MAX_IMPORT_STATEMENTS } from '../src/index.ts';
import { FAKE_API_KEY, type Harness, makeHarness } from './harness.ts';

const SECRET = `s-${crypto.randomUUID()}-${crypto.randomUUID()}`;
const open_: Harness[] = [];
afterEach(async () => {
  await Promise.all(open_.splice(0).map((h) => h.close()));
});
const make = async (options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> => {
  const h = await makeHarness(options);
  open_.push(h);
  return h;
};

/** A populated source: an owner with an admin and an mcp token, a member with a workspace, a revoked token. */
async function source() {
  const src = await make();
  const ownerAdmin = await src.addUser('owner1', 'owner', 'admin');
  const memberMcp = await src.addUser('member1', 'member');
  await src.addWorkspace('team', 'member1');
  await src.storage.createGrant(
    {
      id: 'grant-owner',
      workspaceId: 'ws_team',
      userId: 'owner1',
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
      createdAt: src.clock.now(),
    },
    { audit: { ...(await auditOf(src)) } },
  );
  await src.storage.bindIdentity(
    { id: 'idn-owner', userId: 'owner1', provider: 'github', subject: '4242', createdAt: src.clock.now() },
    { audit: { ...(await auditOf(src)) } },
  );
  return { src, ownerAdmin, memberMcp };
}
async function auditOf(h: Harness) {
  return {
    at: h.clock.now(),
    requestId: 'seed',
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin' as const,
    name: 'seed',
    target: null,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: 'ok',
    keyFingerprint: null,
  };
}

const post = (h: Harness, body: unknown, transferKey: string | null, secret: string | null = SECRET) =>
  h.request('/admin/v1/bootstrap', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret === null ? {} : { 'lb-bootstrap-secret': secret }),
      ...(transferKey === null ? {} : { 'lb-transfer-key': transferKey }),
    },
    body: JSON.stringify(body),
  });

const seal = (payload: unknown, key: string): Promise<TransferBundle> =>
  sealTransfer(JSON.stringify(payload), key);

describe('export and import round trip', () => {
  it('moves users, credentials, scopes, workspaces, grants and tokens; old tokens work; keys are re-sealed', async () => {
    const { src, ownerAdmin, memberMcp } = await source();
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    expect(exported.counts).toMatchObject({
      users: 2,
      credentials: 1,
      scopes: 1,
      workspaces: 1,
      tokens: 2,
      identities: 1,
    });
    // The plain key is only inside the sealed bundle.
    const text = JSON.stringify(exported.bundle);
    expect(text).not.toContain(FAKE_API_KEY);
    expect(text).not.toContain(ownerAdmin);
    expect(text).not.toContain(memberMcp);
    expect(text).not.toContain(exported.transferKey);

    const dst = await make({ admin: true, bootstrapSecret: SECRET });
    const res = await post(dst, { import: exported.bundle }, exported.transferKey);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { imported: Record<string, number>; sealedUnder: string };
    expect(body.imported).toMatchObject({ users: 2, credentials: 1, scopes: 1, workspaces: 1, tokens: 2 });
    expect(body.sealedUnder).toBe(dst.ring.sealingKid);
    expect(JSON.stringify(body)).not.toContain(FAKE_API_KEY);
    // The binding moved: the same provider account signs in to the same user (no sessions or logins came along).
    expect((await dst.storage.findIdentity('github', '4242'))?.user.id).toBe('owner1');
    expect(body.imported['identities']).toBe(1);

    // The credential opens under the destination key, bound to its record id, and not under the source key.
    const row = await dst.storage.getCredential('cr_team');
    expect(row).toBeDefined();
    expect(sealedKid(row?.sealed ?? '')).toBe(dst.ring.sealingKid);
    expect((await open(dst.ring, 'storefront-key', 'cr_team', row?.sealed ?? '')).reveal()).toBe(
      FAKE_API_KEY,
    );
    await expect(open(dst.ring, 'storefront-key', 'other-id', row?.sealed ?? '')).rejects.toThrow();
    expect(row?.status).toBe('unknown');

    // Old device tokens work against the new server, for the surface they were made for.
    expect((await dst.request('/admin/v1/me', { token: ownerAdmin })).status).toBe(200);
    expect((await dst.request('/admin/v1/me', { token: memberMcp })).status).toBe(401);
    const client = await dst.connect('team', memberMcp);
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.stringify(who)).toContain('scope-team');
    expect(dst.upstreamKeys.every((k) => k === FAKE_API_KEY || k === '')).toBe(true);

    // Audit rows: one for the import and one per credential, no secrets.
    const audit = await dst.storage.queryAudit({ action: 'admin', limit: 50 });
    expect(audit.map((a) => a.name).sort()).toEqual(['credential.create', 'database.import']);
    const dump = JSON.stringify(audit) + dst.logLines.join('\n');
    for (const secret of [FAKE_API_KEY, exported.transferKey, SECRET, ownerAdmin, memberMcp]) {
      expect(dump).not.toContain(secret);
    }
    // The endpoint is closed afterwards.
    expect((await post(dst, { import: exported.bundle }, exported.transferKey)).status).toBe(409);
  });

  it('leaves out revoked and expired tokens and the audit log', async () => {
    const { src } = await source();
    const now = src.clock.now();
    const base = {
      userId: 'member1',
      name: 'x',
      scope: 'mcp' as const,
      createdAt: now,
      lastUsedAt: null,
    };
    const aud = { audit: await auditOf(src) };
    await src.storage.createToken(
      {
        ...base,
        id: 'rev',
        prefix: 'aaaaaaaa',
        hash: 'a'.repeat(64),
        expiresAt: now + 10_000,
        revokedAt: now,
      },
      aud,
    );
    await src.storage.createToken(
      { ...base, id: 'exp', prefix: 'bbbbbbbb', hash: 'b'.repeat(64), expiresAt: now - 1, revokedAt: null },
      aud,
    );
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    expect(exported.counts.tokens).toBe(2);
    const dst = await make({ admin: true, bootstrapSecret: SECRET });
    expect((await post(dst, { import: exported.bundle }, exported.transferKey)).status).toBe(201);
    expect(await dst.storage.getToken('rev')).toBeUndefined();
    expect(await dst.storage.getToken('exp')).toBeUndefined();
  });

  it('refuses to export a database whose credential cannot be opened, naming the credential only', async () => {
    const { src } = await source();
    const other = await make();
    await expect(
      exportBundle({ storage: src.storage, ring: other.ring, clock: systemClock }),
    ).rejects.toThrow(/cr_team/);
  });
});

describe('import refusals', () => {
  it('needs the transfer key header, and a key that opens the bundle', async () => {
    const { src } = await source();
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    const dst = await make({ admin: true, bootstrapSecret: SECRET });
    expect((await post(dst, { import: exported.bundle }, null)).status).toBe(400);
    for (const key of ['short', generateTransferKey(), `${exported.transferKey}x`]) {
      const res = await post(dst, { import: exported.bundle }, key);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(key);
    }
    expect(await dst.storage.listUsers()).toEqual([]);
  });

  it('refuses an altered or foreign bundle without echoing it', async () => {
    const { src } = await source();
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    const dst = await make({ admin: true, bootstrapSecret: SECRET });
    const flipped = {
      ...exported.bundle,
      ciphertext: `${exported.bundle.ciphertext.slice(0, 10)}${exported.bundle.ciphertext[10] === 'A' ? 'B' : 'A'}${exported.bundle.ciphertext.slice(11)}`,
    };
    const cases: unknown[] = [
      flipped,
      { ...exported.bundle, version: 2 },
      { ...exported.bundle, extra: 'canary-field-77' },
      { ...exported.bundle, format: 'other' },
      'canary-string-91',
      [],
      null,
    ];
    for (const bundle of cases) {
      const res = await post(dst, { import: bundle }, exported.transferKey);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toMatch(/canary/);
    }
    expect(await dst.storage.listUsers()).toEqual([]);
  });

  it('answers 409 on a database that has users, and writes nothing', async () => {
    const { src } = await source();
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    const dst = await make({ admin: true, bootstrapSecret: SECRET });
    await dst.addUser('someone', 'member');
    const res = await post(dst, { import: exported.bundle }, exported.transferKey);
    expect(res.status).toBe(409);
    expect((await dst.storage.listUsers()).map((u) => u.id)).toEqual(['someone']);
    expect(await dst.storage.listCredentials()).toEqual([]);
  });

  it('needs the bootstrap secret like any bootstrap', async () => {
    const { src } = await source();
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    const dst = await make({ admin: true, bootstrapSecret: SECRET });
    expect((await post(dst, { import: exported.bundle }, exported.transferKey, 'wrong')).status).toBe(401);
    expect((await post(dst, { import: exported.bundle }, exported.transferKey, null)).status).toBe(401);
    expect(await dst.storage.listUsers()).toEqual([]);
  });
});

describe('import validation of the opened data', () => {
  const now = Date.now();
  const user = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    email: null,
    name: id,
    role: 'owner',
    disabledAt: null,
    createdAt: now,
    ...over,
  });
  const payload = (over: Record<string, unknown> = {}) => ({
    payloadVersion: 1,
    exportedAt: now,
    users: [user('o1')],
    credentials: [],
    scopes: [],
    workspaces: [],
    grants: [],
    tokens: [],
    ...over,
  });
  const identity = (id: string, userId: string, provider: string, subject: string) => ({
    id,
    userId,
    provider,
    subject,
    createdAt: now,
  });
  const prefixOf = (n: number): string => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    return `aaaaaa${alphabet[Math.floor(n / 32) % 32]}${alphabet[n % 32]}`;
  };
  const token = (id: string, userId: string, n: number, over: Record<string, unknown> = {}) => ({
    id,
    userId,
    name: 'device',
    scope: 'mcp',
    prefix: prefixOf(n),
    hash: n.toString(16).padStart(64, '0'),
    createdAt: now,
    expiresAt: now + 1e9,
    lastUsedAt: null,
    revokedAt: null,
    ...over,
  });

  async function attempt(body: unknown) {
    const dst = await make({ admin: true, bootstrapSecret: SECRET });
    const key = generateTransferKey();
    const res = await post(dst, { import: await seal(body, key) }, key);
    return { dst, res, text: await res.text() };
  }

  it('imports identities of a version 2 bundle and a version 1 bundle without any', async () => {
    const v2 = await attempt(
      payload({ payloadVersion: 2, identities: [identity('i1', 'o1', 'github', '4242')] }),
    );
    expect(v2.res.status).toBe(201);
    expect((await v2.dst.storage.findIdentity('github', '4242'))?.user.id).toBe('o1');
    expect(JSON.parse(v2.text).imported.identities).toBe(1);
    const v1 = await attempt(payload({ payloadVersion: 1 }));
    expect(v1.res.status).toBe(201);
    expect(JSON.parse(v1.text).imported.identities).toBe(0);
    expect(await v1.dst.storage.listIdentities('o1')).toEqual([]);
  });

  it('accepts the minimal valid payload', async () => {
    const { dst, res } = await attempt(payload());
    expect(res.status).toBe(201);
    expect((await dst.storage.listUsers()).map((u) => u.id)).toEqual(['o1']);
  });

  it.each([
    ['unknown payload fields', payload({ surprise: 1 })],
    ['a different payload version', payload({ payloadVersion: 3 })],
    ['an identity of an unknown user', payload({ identities: [identity('i1', 'ghost', 'google', 'a')] })],
    [
      'two identities for one provider account',
      payload({
        users: [user('o1'), user('o2', { role: 'admin' })],
        identities: [identity('i1', 'o1', 'google', 'a'), identity('i2', 'o2', 'google', 'a')],
      }),
    ],
    [
      'two identities of one user for one provider',
      payload({ identities: [identity('i1', 'o1', 'google', 'a'), identity('i2', 'o1', 'google', 'b')] }),
    ],
    [
      'an identity with a session field',
      payload({ identities: [{ ...identity('i1', 'o1', 'google', 'a'), csrf: 'x' }] }),
    ],
    ['no users', payload({ users: [] })],
    ['no enabled owner', payload({ users: [user('o1', { role: 'member' })] })],
    ['a disabled only owner', payload({ users: [user('o1', { disabledAt: now })] })],
    ['duplicate user ids', payload({ users: [user('o1'), user('o1', { name: 'again' })] })],
    ['a bad role', payload({ users: [user('o1', { role: 'root' })] })],
    ['a bad email', payload({ users: [user('o1', { email: 'nope' })] })],
    ['a token of an unknown user', payload({ tokens: [token('t1', 'ghost', 1)] })],
    ['a bad token hash', payload({ tokens: [token('t1', 'o1', 1, { hash: 'short' })] })],
    [
      'an admin token of a member',
      payload({
        users: [user('o1'), user('m1', { role: 'member' })],
        tokens: [token('t1', 'm1', 1, { scope: 'admin' })],
      }),
    ],
    [
      'a grant to an unknown workspace',
      payload({
        grants: [
          {
            id: 'g1',
            workspaceId: 'ghost',
            userId: 'o1',
            scopes: null,
            groups: null,
            tools: null,
            callBudget: null,
            createdAt: now,
          },
        ],
      }),
    ],
    [
      'a scope naming an unknown credential',
      payload({
        scopes: [
          {
            id: 's1',
            name: 'north',
            credentialId: 'ghost',
            createdAt: now,
            updatedAt: now,
            config: { api: 'catalog-service', environmentId: 'lb-test-0000-env' },
          },
        ],
      }),
    ],
    [
      'a credential with a space in the key',
      payload({
        credentials: [
          {
            id: 'c1',
            name: 'north',
            kind: 'storefront-key',
            key: 'has a space in it',
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    ],
  ])('refuses %s with a 400 and writes nothing', async (_label, body) => {
    const { dst, res, text } = await attempt(body);
    expect(res.status).toBe(400);
    expect(JSON.parse(text).error.code).toBe('LB_INPUT_INVALID');
    expect(text).not.toContain('has a space');
    expect(await dst.storage.listUsers()).toEqual([]);
    expect(await dst.storage.queryAudit({})).toEqual([]);
  });

  it('refuses a bundle with more writes than one batch may hold', async () => {
    const users = [user('o1'), ...Array.from({ length: 299 }, (_, i) => user(`u${i}`, { role: 'member' }))];
    const tokens = Array.from({ length: 600 }, (_, i) => token(`t${i}`, users[i % 300]?.id as string, i + 1));
    expect(users.length + tokens.length).toBeGreaterThan(MAX_IMPORT_STATEMENTS - 3);
    const { res, text } = await attempt(payload({ users, tokens }));
    expect(res.status).toBe(400);
    expect(text).toContain('too large');
  });

  describe('the admin API invariants', () => {
    const DAY = 86_400_000;
    const cred = {
      id: 'c1',
      name: 'north-key',
      kind: 'storefront-key',
      key: `lb-test-key-${crypto.randomUUID()}`,
      createdAt: now,
      updatedAt: now,
    };
    const scope = (id: string, name: string, over: Record<string, unknown> = {}) => ({
      id,
      name,
      credentialId: 'c1',
      createdAt: now,
      updatedAt: now,
      config: { api: 'catalog-service', environmentId: 'lb-test-0000-env' },
      ...over,
    });
    const workspace = (over: Record<string, unknown> = {}) => ({
      id: 'w1',
      name: 'team',
      mode: 'stored',
      groups: ['core', 'search'],
      tools: null,
      callBudget: 20,
      dailyQuota: null,
      defaultScope: null,
      disabledAt: null,
      createdAt: now,
      updatedAt: now,
      scopeIds: ['s1'],
      ...over,
    });
    const grant = (over: Record<string, unknown> = {}) => ({
      id: 'g1',
      workspaceId: 'w1',
      userId: 'o1',
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
      createdAt: now,
      ...over,
    });
    const world = (over: Record<string, unknown> = {}) =>
      payload({ credentials: [cred], scopes: [scope('s1', 'north')], workspaces: [workspace()], ...over });

    it('accepts a consistent world', async () => {
      const { res } = await attempt(world({ grants: [grant({ scopes: ['north'], groups: ['core'] })] }));
      expect(res.status).toBe(201);
    });

    it.each([
      [
        'a token that lives more than 365 days',
        payload({ tokens: [token('t1', 'o1', 1, { expiresAt: now + 366 * DAY })] }),
        /tokens\[0\]: expiresAt/,
      ],
      [
        'more than 20 live tokens for a user',
        payload({ tokens: Array.from({ length: 21 }, (_, i) => token(`t${i}`, 'o1', i + 1)) }),
        /live tokens/,
      ],
      [
        'an admin token of a member',
        payload({
          users: [user('o1'), user('m1', { role: 'member' })],
          tokens: [token('t1', 'm1', 1, { scope: 'admin' })],
        }),
        /admin token/,
      ],
      [
        'a defaultScope that is not a scope of the workspace',
        world({ workspaces: [workspace({ defaultScope: 'elsewhere' })] }),
        /workspaces\[0\]: defaultScope/,
      ],
      [
        'scopeIds on a pass-through workspace',
        world({ workspaces: [workspace({ mode: 'pass-through' })] }),
        /pass-through workspace has no scopeIds/,
      ],
      [
        'a defaultScope on a pass-through workspace',
        world({ workspaces: [workspace({ mode: 'pass-through', scopeIds: [], defaultScope: 'north' })] }),
        /pass-through workspace has no scopeIds/,
      ],
      [
        'an optimizer scope that has a credential',
        world({
          scopes: [
            scope('s1', 'north', {
              config: { api: 'optimizer', tenantId: 'tenant-1', viewId: 'lb-test-view' },
            }),
          ],
        }),
        /scopes\[0\]: a Commerce Optimizer scope takes no credentialId/,
      ],
      [
        'a catalog scope without a credential',
        world({ scopes: [scope('s1', 'north', { credentialId: null })] }),
        /scopes\[0\]: credentialId is required/,
      ],
      [
        'a grant with a scope outside the workspace',
        world({ grants: [grant({ scopes: ['other-scope'] })] }),
        /grants\[0\]: scopes/,
      ],
      [
        'a grant with a group outside the workspace',
        world({ grants: [grant({ groups: ['diagnostics'] })] }),
        /grants\[0\]: groups/,
      ],
      [
        'a grant with a tool outside the workspace',
        world({
          workspaces: [workspace({ tools: ['whoami'] })],
          grants: [grant({ tools: ['get_product'] })],
        }),
        /grants\[0\]: tools/,
      ],
      [
        'a grant with a higher budget than the workspace',
        world({ grants: [grant({ callBudget: 21 })] }),
        /grants\[0\]: callBudget/,
      ],
      [
        'a scope narrowing on a pass-through workspace',
        world({
          workspaces: [workspace({ mode: 'pass-through', scopeIds: [] })],
          grants: [grant({ scopes: ['north'] })],
        }),
        /pass-through workspace has no scopes to narrow/,
      ],
    ])('refuses %s, naming the field and no value', async (_label, body, message) => {
      const { dst, res, text } = await attempt(body);
      expect(res.status).toBe(400);
      expect(text).toMatch(message);
      for (const value of [cred.key, 'other-scope', 'elsewhere', 'tenant-1'])
        expect(text).not.toContain(value);
      expect(await dst.storage.listUsers()).toEqual([]);
    });
  });
});
