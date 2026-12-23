// SPDX-License-Identifier: Apache-2.0
import { CORE_TOOLS, type ToolDefinition } from '@livesearch-bridge/core';
import type {
  AccessRows,
  CredentialRow,
  GrantRow,
  MemberScopeRow,
  ScopeRow,
  UserRow,
  WorkspaceRow,
} from '@livesearch-bridge/storage';
import { describe, expect, it } from 'vitest';
import { adminTestKeys } from '../../core/test/harness/index.ts';
import {
  buildScopes,
  grantHasAdmin,
  KeyRing,
  resolveAccess,
  ScopeBuildError,
  seal,
  sealAdminKeyPair,
} from '../src/index.ts';

const NOW = 1_800_000_000_000;
const HARD = 8;
// With monitors on (ADR-0022), so the matrix covers every tool; without them is a case of its own below.
const deps = { now: NOW, tools: CORE_TOOLS, hardCallBudget: HARD, monitors: true };

const user: UserRow = { id: 'u1', email: null, name: 'Ana', role: 'member', disabledAt: null, createdAt: 0 };
const commerceConfig = {
  environment: 'sandbox',
  api: 'search',
  environmentId: 'env-12345678',
  websiteCode: 'base',
  storeCode: 'main',
  storeViewCode: 'default',
  customerGroup: '0',
};
const scopeRow = (name: string, credentialId: string | null, config: unknown = commerceConfig): ScopeRow => ({
  id: `sc_${name}`,
  name,
  config: JSON.stringify(config),
  credentialId,
  createdAt: 0,
  updatedAt: 0,
});
const credRow = (id: string, sealed = 'x'): CredentialRow => ({
  id,
  name: id,
  kind: 'storefront-key',
  sealed,
  hint: '…abcd',
  status: 'unknown',
  statusCode: null,
  checkedAt: null,
  createdAt: 0,
  updatedAt: 0,
});
const scopes = ['s_a', 's_b', 's_c'].map((n) => scopeRow(n, `cr_${n}`));
const credentials = ['s_a', 's_b', 's_c'].map((n) => credRow(`cr_${n}`));

const workspace = (over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({
  id: 'w1',
  name: 'shop',
  mode: 'stored',
  groups: ['core', 'search', 'catalog'],
  tools: null,
  callBudget: 5,
  dailyQuota: 500,
  defaultScope: 's_b',
  memberScopes: false,
  disabledAt: null,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const grant = (over: Partial<GrantRow> = {}): GrantRow => ({
  id: 'g1',
  workspaceId: 'w1',
  userId: 'u1',
  scopes: null,
  groups: null,
  tools: null,
  callBudget: null,
  createdAt: 0,
  ...over,
});
const rows = (w: WorkspaceRow, g: GrantRow): AccessRows => ({
  user,
  workspace: w,
  grant: g,
  scopes,
  credentials,
  memberScopes: [],
});

const inGroups = (...g: string[]) => CORE_TOOLS.filter((t) => g.includes(t.group)).map((t) => t.name);
const wsToolList = inGroups('core', 'search', 'catalog').filter((_, i) => i % 2 === 0);

type Variant<T> = Array<[string, T]>;
const scopeVariants: Variant<string[] | null> = [
  ['absent', null],
  ['narrower', ['s_c']],
  ['disjoint', ['zzz']],
  ['wider', ['s_a', 's_b', 's_c', 's_extra']],
];
const groupVariants: Variant<string[] | null> = [
  ['absent', null],
  ['narrower', ['core']],
  ['disjoint', ['diagnostics']],
  ['wider', ['core', 'search', 'catalog', 'diagnostics']],
];
const budgetVariants: Variant<number | null> = [
  ['absent', null],
  ['narrower', 2],
  ['disjoint', 0],
  ['wider', 100],
];
const wsToolVariants: Variant<string[] | null> = [
  ['absent', null],
  ['listed', wsToolList],
];

function toolVariants(ws: string[] | null): Variant<string[] | null> {
  const base = ws ?? CORE_TOOLS.map((t) => t.name);
  return [
    ['absent', null],
    ['narrower', base.slice(0, 2)],
    ['disjoint', ['no_such_tool']],
    ['wider', [...CORE_TOOLS.map((t) => t.name), 'no_such_tool']],
  ];
}

interface Expected {
  ok: boolean;
  scopes: string[];
  groups: string[];
  tools: string[];
  budget: number;
  defaultScope: string;
}

function oracle(w: WorkspaceRow, g: GrantRow): Expected {
  const wsScopes = ['s_a', 's_b', 's_c'];
  const sc = wsScopes.filter((n) => g.scopes === null || g.scopes.includes(n));
  const gr = w.groups.filter((x) => g.groups === null || g.groups.includes(x));
  const budget = Math.min(w.callBudget, g.callBudget ?? Infinity, HARD);
  const tools = CORE_TOOLS.filter(
    (t) =>
      gr.includes(t.group) &&
      (w.tools === null || w.tools.includes(t.name)) &&
      (g.tools === null || g.tools.includes(t.name)) &&
      t.cost <= budget,
  ).map((t) => t.name);
  return {
    ok: sc.length > 0 && gr.length > 0 && budget >= 1 && tools.length > 0,
    scopes: sc,
    groups: gr,
    tools,
    budget,
    defaultScope: sc.includes('s_b') ? 's_b' : (sc[0] as string),
  };
}

describe('resolveAccess narrowing (every combination)', () => {
  let cases = 0;
  for (const [wtName, wt] of wsToolVariants) {
    for (const [sName, s] of scopeVariants) {
      for (const [gName, gr] of groupVariants) {
        for (const [bName, b] of budgetVariants) {
          for (const [tName, t] of toolVariants(wt)) {
            const label = `workspace tools ${wtName}; grant scopes ${sName}, groups ${gName}, tools ${tName}, budget ${bName}`;
            it(label, () => {
              cases++;
              const w = workspace({ tools: wt });
              const g = grant({ scopes: s, groups: gr, tools: t, callBudget: b });
              const want = oracle(w, g);
              const got = resolveAccess(rows(w, g), deps);
              expect(got.ok).toBe(want.ok);
              if (!got.ok) return;
              const a = got.access;
              expect(a.scopes.map((x) => x.scope.name)).toEqual(want.scopes);
              expect([...a.groups].sort()).toEqual([...want.groups].sort());
              expect([...a.toolNames].sort()).toEqual([...want.tools].sort());
              expect(a.callBudget).toBe(want.budget);
              expect(a.defaultScope).toBe(want.defaultScope);
              // never wider than the workspace
              expect(a.callBudget).toBeLessThanOrEqual(w.callBudget);
              expect(a.tools.every((x) => x.cost <= a.callBudget)).toBe(true);
              expect(a.dailyQuota).toBe(500);
              expect(a.tools.every((x) => a.groups.includes(x.group))).toBe(true);
            });
          }
        }
      }
    }
  }
  it('covered the whole table', () => {
    expect(cases).toBe(2 * 4 * 4 * 4 * 4);
  });
});

describe('resolveAccess other rules', () => {
  it('offers the monitor tools only on a host with monitors, to a stored workspace', () => {
    const names = (mode: 'stored' | 'pass-through', monitors: boolean) => {
      const r = resolveAccess(rows(workspace({ mode }), grant()), { ...deps, monitors });
      return r.ok ? r.access.toolNames.filter((n) => n.includes('monitor')).sort() : [];
    };
    expect(names('stored', true)).toEqual(['get_monitor_history', 'list_monitors']);
    expect(names('stored', false)).toEqual([]);
    expect(names('pass-through', true)).toEqual([]);
  });

  const base = () => rows(workspace(), grant());

  it('denies with one shape when nothing was loaded', () => {
    expect(resolveAccess(undefined, deps)).toEqual({ ok: false });
  });

  it('denies disabled users and workspaces, with the same answer', () => {
    const a = resolveAccess({ ...base(), user: { ...user, disabledAt: 1 } }, deps);
    const b = resolveAccess(rows(workspace({ disabledAt: 1 }), grant()), deps);
    const c = resolveAccess(undefined, deps);
    expect(a).toEqual(c);
    expect(b).toEqual(c);
  });

  it('denies a grant that belongs to another user or workspace', () => {
    expect(resolveAccess(rows(workspace(), grant({ userId: 'u2' })), deps).ok).toBe(false);
    expect(resolveAccess(rows(workspace(), grant({ workspaceId: 'w2' })), deps).ok).toBe(false);
  });

  it('is capped by the server hard limit', () => {
    const r = resolveAccess(rows(workspace({ callBudget: 50 }), grant({ callBudget: 40 })), deps);
    expect(r.ok && r.access.callBudget).toBe(HARD);
  });

  it('hides tools whose cost exceeds the budget', () => {
    const costly = CORE_TOOLS.filter((t) => t.cost > 1);
    expect(costly.length).toBeGreaterThan(0);
    const r = resolveAccess(
      rows(workspace({ callBudget: 1, groups: ['core', 'search', 'catalog', 'diagnostics'] }), grant()),
      deps,
    );
    expect(r.ok).toBe(true);
    if (r.ok) for (const t of costly) expect(r.access.toolNames).not.toContain(t.name);
  });

  it('refuses unknown or reserved groups', () => {
    expect(resolveAccess(rows(workspace({ groups: ['admin', 'writes', 'bogus'] }), grant()), deps).ok).toBe(
      false,
    );
  });

  it('default scope: the workspace default if the grant keeps it, else the first by name', () => {
    const keep = resolveAccess(
      rows(workspace({ defaultScope: 's_c' }), grant({ scopes: ['s_a', 's_c'] })),
      deps,
    );
    expect(keep.ok && keep.access.defaultScope).toBe('s_c');
    const drop = resolveAccess(
      rows(workspace({ defaultScope: 's_b' }), grant({ scopes: ['s_c', 's_a'] })),
      deps,
    );
    expect(drop.ok && drop.access.defaultScope).toBe('s_a');
    const none = resolveAccess(rows(workspace({ defaultScope: null }), grant()), deps);
    expect(none.ok && none.access.defaultScope).toBe('s_a');
  });

  it('drops a scope whose credential is missing instead of serving it without a key', () => {
    const r = resolveAccess({ ...base(), credentials: credentials.filter((c) => c.id !== 'cr_s_a') }, deps);
    expect(r.ok && r.access.scopes.map((s) => s.scope.name)).toEqual(['s_b', 's_c']);
    const none = resolveAccess({ ...base(), credentials: [] }, deps);
    expect(none.ok).toBe(false);
  });

  it('pass-through workspaces have no stored scopes but still check groups, tools and budget', () => {
    const w = workspace({ mode: 'pass-through', defaultScope: 's_b' });
    const r = resolveAccess({ ...rows(w, grant()), scopes: [], credentials: [], memberScopes: [] }, deps);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.access.mode).toBe('pass-through');
      expect(r.access.scopes).toEqual([]);
      expect(r.access.defaultScope).toBeNull();
      expect(r.access.toolNames.length).toBeGreaterThan(0);
    }
    expect(resolveAccess(rows({ ...w, groups: ['core'] }, grant({ groups: ['diagnostics'] })), deps).ok).toBe(
      false,
    );
    expect(resolveAccess(rows(w, grant({ callBudget: 0 })), deps).ok).toBe(false);
    expect(resolveAccess(rows(w, grant({ tools: ['no_such_tool'] })), deps).ok).toBe(false);
  });

  it('result is frozen', () => {
    const r = resolveAccess(base(), deps);
    expect(r.ok && Object.isFrozen(r.access)).toBe(true);
  });
});

describe('buildScopes', () => {
  const rawKey = () => crypto.getRandomValues(new Uint8Array(32));

  it('opens keys, sets credential ids and the default scope', async () => {
    const ring = await KeyRing.fromKeys([rawKey()]);
    const sealedA = await seal(ring, 'storefront-key', 'cr_s_a', 'key-for-a-0001');
    const sealedB = await seal(ring, 'storefront-key', 'cr_s_b', 'key-for-b-0002');
    const optimizer = {
      environment: 'sandbox',
      api: 'optimizer',
      region: 'na1',
      tenantId: 'tenant-one',
      viewId: 'view1',
    };
    const all = [scopeRow('s_a', 'cr_s_a'), scopeRow('s_b', 'cr_s_b'), scopeRow('s_opt', null, optimizer)];
    const r = resolveAccess(
      {
        user,
        workspace: workspace({ defaultScope: 's_b' }),
        grant: grant(),
        scopes: all,
        credentials: [credRow('cr_s_a', sealedA), credRow('cr_s_b', sealedB)],
        memberScopes: [],
      },
      deps,
    );
    if (!r.ok) throw new Error('expected access');
    const set = await buildScopes(r.access, ring);
    expect(set.names()).toEqual(['s_a', 's_b', 's_opt']);
    expect(set.defaultName).toBe('s_b');
    const a = set.get('s_a');
    expect(a.credentialId).toBe('cr_s_a');
    expect('apiKey' in a && a.apiKey?.reveal()).toBe('key-for-a-0001');
    expect(set.get('s_opt').credentialId).toBe('scope:sc_s_opt');
    expect(JSON.stringify(set.get('s_b'))).not.toContain('key-for-b-0002');
  });

  it('drops a Commerce scope that has no credential instead of calling upstream keyless', async () => {
    const ring = await KeyRing.fromKeys([rawKey()]);
    const sealed = await seal(ring, 'storefront-key', 'cr_s_a', 'real-key-000001');
    const rows = (scopes: ScopeRow[]) => ({
      user,
      workspace: workspace({ defaultScope: 's_keyless' }),
      grant: grant(),
      scopes,
      credentials: [credRow('cr_s_a', sealed)],
      memberScopes: [],
    });
    const r = resolveAccess(rows([scopeRow('s_a', 'cr_s_a'), scopeRow('s_keyless', null)]), deps);
    if (!r.ok) throw new Error('expected access');
    const set = await buildScopes(r.access, ring);
    expect(set.names()).toEqual(['s_a']);
    const only = resolveAccess(rows([scopeRow('s_keyless', null)]), deps);
    if (!only.ok) throw new Error('expected access');
    await expect(buildScopes(only.access, ring)).rejects.toBeInstanceOf(ScopeBuildError);
  });

  it('ignores an apiKey smuggled into the stored config', async () => {
    const ring = await KeyRing.fromKeys([rawKey()]);
    const sealed = await seal(ring, 'storefront-key', 'cr_s_a', 'real-key-000001');
    const r = resolveAccess(
      {
        user,
        workspace: workspace(),
        grant: grant({ scopes: ['s_a'] }),
        scopes: [scopeRow('s_a', 'cr_s_a', { ...commerceConfig, apiKey: 'planted', credentialId: 'other' })],
        credentials: [credRow('cr_s_a', sealed)],
        memberScopes: [],
      },
      deps,
    );
    if (!r.ok) throw new Error('expected access');
    const s = (await buildScopes(r.access, ring)).get('s_a');
    expect('apiKey' in s && s.apiKey?.reveal()).toBe('real-key-000001');
    expect(s.credentialId).toBe('cr_s_a');
  });

  it('fails with our own message on invalid config and on a credential moved to another record', async () => {
    const ring = await KeyRing.fromKeys([rawKey()]);
    const sealedElsewhere = await seal(ring, 'storefront-key', 'someone-else', 'real-key-000001');
    const make = (config: unknown, sealed: string) =>
      resolveAccess(
        {
          user,
          workspace: workspace(),
          grant: grant({ scopes: ['s_a'] }),
          scopes: [scopeRow('s_a', 'cr_s_a', config)],
          credentials: [credRow('cr_s_a', sealed)],
          memberScopes: [],
        },
        deps,
      );
    const bad = make({ ...commerceConfig, storeCode: 'bad code!' }, sealedElsewhere);
    if (!bad.ok) throw new Error('expected access');
    await expect(buildScopes(bad.access, ring)).rejects.toBeInstanceOf(ScopeBuildError);
    const moved = make(commerceConfig, sealedElsewhere);
    if (!moved.ok) throw new Error('expected access');
    await expect(buildScopes(moved.access, ring)).rejects.toMatchObject({
      name: 'SealError',
      code: 'auth-failed',
    });
    const text = make('not json', 'x');
    const textRaw = resolveAccess(
      {
        user,
        workspace: workspace(),
        grant: grant({ scopes: ['s_a'] }),
        scopes: [{ ...scopeRow('s_a', 'cr_s_a'), config: '{nope' }],
        credentials: [credRow('cr_s_a')],
        memberScopes: [],
      },
      deps,
    );
    if (!textRaw.ok || !text.ok) throw new Error('expected access');
    await expect(buildScopes(textRaw.access, ring)).rejects.toBeInstanceOf(ScopeBuildError);
  });

  it('refuses pass-through workspaces', async () => {
    const ring = await KeyRing.fromKeys([rawKey()]);
    const r = resolveAccess(
      {
        user,
        workspace: workspace({ mode: 'pass-through' }),
        grant: grant(),
        scopes: [],
        credentials: [],
        memberScopes: [],
      },
      deps,
    );
    if (!r.ok) throw new Error('expected access');
    await expect(buildScopes(r.access, ring)).rejects.toBeInstanceOf(ScopeBuildError);
  });
});

describe('personal scopes (ADR-0018)', () => {
  const rawKey = () => crypto.getRandomValues(new Uint8Array(32));
  const mine = (name: string, over: Partial<MemberScopeRow> = {}): MemberScopeRow => ({
    id: `ms_${name}`,
    userId: 'u1',
    name,
    config: JSON.stringify(commerceConfig),
    sealed: 'x',
    hint: 'abcd',
    status: 'unknown',
    statusCode: null,
    checkedAt: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  });
  const withMine = (w: WorkspaceRow, g: GrantRow, own: MemberScopeRow[]): AccessRows => ({
    ...rows(w, g),
    memberScopes: own,
  });
  const allowing = () => workspace({ memberScopes: true });

  it('adds the personal scopes to the workspace scopes, by name', () => {
    const r = resolveAccess(withMine(allowing(), grant(), [mine('zz'), mine('aa')]), deps);
    expect(r.ok && r.access.scopes.map((s) => s.scope.name)).toEqual(['s_a', 's_b', 's_c']);
    expect(r.ok && r.access.personalScopes.map((m) => m.name)).toEqual(['aa', 'zz']);
    expect(r.ok && r.access.skippedPersonal).toEqual([]);
  });

  it('ignores them when the workspace does not allow them', () => {
    const r = resolveAccess(withMine(workspace(), grant(), [mine('aa')]), deps);
    expect(r.ok && r.access.personalScopes).toEqual([]);
  });

  it('ignores them in a pass-through workspace', () => {
    const w = workspace({ mode: 'pass-through', memberScopes: true, defaultScope: null });
    const r = resolveAccess({ ...withMine(w, grant(), [mine('aa')]), scopes: [], credentials: [] }, deps);
    expect(r.ok && r.access.personalScopes).toEqual([]);
    expect(r.ok && r.access.scopes).toEqual([]);
  });

  it('never shadows a workspace scope the user has: the workspace wins and the name is reported', () => {
    const r = resolveAccess(withMine(allowing(), grant(), [mine('s_a'), mine('aa')]), deps);
    expect(r.ok && r.access.personalScopes.map((m) => m.name)).toEqual(['aa']);
    expect(r.ok && r.access.skippedPersonal).toEqual(['s_a']);
  });

  it('offers the name when the grant narrows the workspace scope away from the user', () => {
    const r = resolveAccess(withMine(allowing(), grant({ scopes: ['s_b'] }), [mine('s_a')]), deps);
    expect(r.ok && r.access.scopes.map((s) => s.scope.name)).toEqual(['s_b']);
    expect(r.ok && r.access.personalScopes.map((m) => m.name)).toEqual(['s_a']);
  });

  it('grant narrowing of scopes does not hide them, even an empty narrowing', () => {
    const r = resolveAccess(withMine(allowing(), grant({ scopes: ['zzz'] }), [mine('aa')]), deps);
    expect(r.ok).toBe(true);
    expect(r.ok && r.access.scopes).toEqual([]);
    expect(r.ok && r.access.personalScopes.map((m) => m.name)).toEqual(['aa']);
    expect(r.ok && r.access.defaultScope).toBe('aa');
    // ...while the same grant without a personal scope is refused.
    expect(resolveAccess(rows(allowing(), grant({ scopes: ['zzz'] })), deps).ok).toBe(false);
  });

  it('groups, tools and budget still apply', () => {
    expect(
      resolveAccess(withMine(allowing(), grant({ groups: ['diagnostics'] }), [mine('aa')]), deps).ok,
    ).toBe(false);
    expect(resolveAccess(withMine(allowing(), grant({ callBudget: 0 }), [mine('aa')]), deps).ok).toBe(false);
  });

  it('never takes a row of another user, and a disabled user gets nothing', () => {
    const r = resolveAccess(withMine(allowing(), grant(), [mine('theirs', { userId: 'u2' })]), deps);
    expect(r.ok && r.access.personalScopes).toEqual([]);
    const off = resolveAccess(
      { ...withMine(allowing(), grant(), [mine('aa')]), user: { ...user, disabledAt: 1 } },
      deps,
    );
    expect(off).toEqual({ ok: false });
  });

  it('the workspace default stays the default; without one the first workspace scope leads', () => {
    const r = resolveAccess(withMine(allowing(), grant(), [mine('aa')]), deps);
    expect(r.ok && r.access.defaultScope).toBe('s_b');
  });

  it('builds them with their own key, kind and credential id, and skips what cannot be opened', async () => {
    const ring = await KeyRing.fromKeys([rawKey()]);
    const good = mine('good', { sealed: await seal(ring, 'member-scope', 'ms_good', 'personal-key-0001') });
    const wrongKind = mine('wrongkind', {
      sealed: await seal(ring, 'storefront-key', 'ms_wrongkind', 'personal-key-0002'),
    });
    const moved = mine('moved', {
      sealed: await seal(ring, 'member-scope', 'other-id', 'personal-key-0003'),
    });
    const broken = mine('broken', { sealed: good.sealed, config: '{nope' });
    const optimizer = mine('opt', {
      sealed: good.sealed,
      config: JSON.stringify({
        environment: 'sandbox',
        api: 'optimizer',
        region: 'na1',
        tenantId: 'tenant-one',
        viewId: 'view1',
      }),
    });
    const sealedA = await seal(ring, 'storefront-key', 'cr_s_a', 'key-for-a-0001');
    const r = resolveAccess(
      {
        ...withMine(allowing(), grant({ scopes: ['s_a'] }), [good, wrongKind, moved, broken, optimizer]),
        credentials: [credRow('cr_s_a', sealedA)],
      },
      deps,
    );
    if (!r.ok) throw new Error('expected access');
    const skipped: string[] = [];
    const set = await buildScopes(r.access, ring, {
      onSkippedPersonal: (n, why) => skipped.push(`${n}:${why}`),
    });
    expect(set.names()).toEqual(['s_a', 'good']);
    expect(skipped.sort()).toEqual(['broken:invalid', 'moved:key', 'opt:invalid', 'wrongkind:key']);
    const g = set.get('good');
    expect(g.credentialId).toBe('member:ms_good');
    expect('apiKey' in g && g.apiKey?.reveal()).toBe('personal-key-0001');
    expect(set.get('s_a').credentialId).toBe('cr_s_a');
  });

  it('a workspace with only personal scopes can be built; one with none usable cannot', async () => {
    const ring = await KeyRing.fromKeys([rawKey()]);
    const good = mine('good', { sealed: await seal(ring, 'member-scope', 'ms_good', 'personal-key-0001') });
    const only = resolveAccess(
      { ...withMine(allowing(), grant(), [good]), scopes: [], credentials: [] },
      deps,
    );
    if (!only.ok) throw new Error('expected access');
    expect((await buildScopes(only.access, ring)).names()).toEqual(['good']);
    const bad = resolveAccess(
      { ...withMine(allowing(), grant(), [mine('bad')]), scopes: [], credentials: [] },
      deps,
    );
    if (!bad.ok) throw new Error('expected access');
    await expect(buildScopes(bad.access, ring)).rejects.toBeInstanceOf(ScopeBuildError);
  });
});

describe('admin tools (ADR-0020)', () => {
  const adminTool = {
    name: 'test_admin_tool',
    title: 'Admin tool',
    description: 'Test-only admin tool for the access resolver.',
    kind: 'read',
    group: 'admin',
    cost: 1,
    inputSchema: (CORE_TOOLS.find((t) => t.name === 'whoami') as ToolDefinition).inputSchema,
    handler: async () => ({ content: [] }) as never,
  } as unknown as ToolDefinition;
  // The real admin tools are left out: this block is about the resolver, with one known admin tool.
  const tools = [...CORE_TOOLS.filter((t) => t.group !== 'admin'), adminTool];
  const adminCred = (id: string, kind: CredentialRow['kind'] = 'admin-key-pair'): CredentialRow => ({
    ...credRow(id),
    kind,
    gateway: kind === 'admin-key-pair' ? 'production' : null,
  });
  const withAdmin = (names: string[]): AccessRows => ({
    // `groups: null` never carries the admin group: it is named in the grant.
    ...rows(workspace({ groups: ['core', 'admin'] }), grant({ groups: ['core', 'admin'] })),
    scopes: scopes.map((s) => (names.includes(s.name) ? { ...s, adminCredentialId: `ad_${s.name}` } : s)),
    credentials: [...credentials, ...names.map((n) => adminCred(`ad_${n}`))],
  });
  const resolve = (r: AccessRows) => {
    const out = resolveAccess(r, { ...deps, tools });
    if (!out.ok) throw new Error('denied');
    return out.access;
  };

  it('offers them only when a granted scope has an admin credential', () => {
    const without = resolve(
      rows(workspace({ groups: ['core', 'admin'] }), grant({ groups: ['core', 'admin'] })),
    );
    expect(without.toolNames).not.toContain('test_admin_tool');
    expect(without.hiddenWithoutAdmin).toEqual(['test_admin_tool']);
    const withOne = resolve(withAdmin(['s_a']));
    expect(withOne.toolNames).toContain('test_admin_tool');
    expect(withOne.hiddenWithoutAdmin).toEqual([]);
  });

  it('never gives the admin group to a grant with groups null, even on a workspace that has it', () => {
    const open = withAdmin(['s_a']);
    const all = resolve({ ...open, grant: grant({ groups: null }) });
    expect(all.groups).toEqual(['core']);
    expect(all.toolNames).not.toContain('test_admin_tool');
    expect(all.hiddenWithoutAdmin).toEqual([]);
    // Named in the grant, it is given.
    const named = resolve({ ...open, grant: grant({ groups: ['admin', 'core'] }) });
    expect(named.groups).toContain('admin');
    expect(named.toolNames).toContain('test_admin_tool');
    // A grant that names only admin keeps working with the group alone.
    expect(grantHasAdmin(['core', 'admin'], ['admin'])).toBe(true);
    expect(grantHasAdmin(['core', 'admin'], null)).toBe(false);
    expect(grantHasAdmin(['core'], ['admin'])).toBe(false);
  });

  it('enabling the admin group on a workspace later does not reach its existing all-groups grants', () => {
    const before = workspace({ groups: ['core', 'search'] });
    const existing = grant({ groups: null });
    const afterRows = {
      ...withAdmin(['s_a']),
      workspace: { ...before, groups: [...before.groups, 'admin'] },
      grant: existing,
    };
    const r = resolve(afterRows);
    expect(r.groups).not.toContain('admin');
    expect(r.toolNames).not.toContain('test_admin_tool');
  });

  it('does not count a scope the grant leaves out, or a workspace without the group', () => {
    const narrowed = withAdmin(['s_a']);
    expect(resolve({ ...narrowed, grant: grant({ scopes: ['s_b'] }) }).toolNames).not.toContain(
      'test_admin_tool',
    );
    const noGroup = withAdmin(['s_a']);
    const r = resolve({ ...noGroup, workspace: workspace({ groups: ['core'] }) });
    expect(r.toolNames).not.toContain('test_admin_tool');
    expect(r.hiddenWithoutAdmin).toEqual([]);
  });

  it('never counts a credential of the wrong kind, a pass-through workspace or an optimizer scope', () => {
    const wrongKind = withAdmin(['s_a']);
    expect(
      resolve({ ...wrongKind, credentials: [...credentials, adminCred('ad_s_a', 'storefront-key')] })
        .toolNames,
    ).not.toContain('test_admin_tool');
    expect(
      resolve({
        ...withAdmin(['s_a']),
        workspace: workspace({ mode: 'pass-through', groups: ['core', 'admin'] }),
      }).toolNames,
    ).not.toContain('test_admin_tool');
    const optimizer = withAdmin(['s_a']);
    const optimizerRows = {
      ...optimizer,
      scopes: optimizer.scopes.map((s) =>
        s.name === 's_a' ? { ...s, config: JSON.stringify({ api: 'optimizer' }) } : s,
      ),
    };
    expect(resolve(optimizerRows).toolNames).not.toContain('test_admin_tool');
  });

  it('builds a scope with its opened, validated admin credential and leaves a broken one off the scope', async () => {
    const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const keys = await adminTestKeys();
    const good = await sealAdminKeyPair(ring, 'ad_s_a', {
      apiKey: 'lb-test-admin-key-0001',
      privateKey: keys.privatePem,
    });
    const r = withAdmin(['s_a']);
    const build = async (admin: string, skipped: Array<[string, string]> = []) => {
      const sealedRows = await Promise.all(
        r.credentials.map(async (c) => ({
          ...c,
          sealed:
            c.id === 'ad_s_a'
              ? admin
              : await seal(ring, 'storefront-key', c.id, 'lb-test-key-storefront-0001'),
        })),
      );
      return buildScopes(resolve({ ...r, credentials: sealedRows }), ring, {
        onSkippedAdmin: (n, why) => skipped.push([n, why]),
      });
    };
    const set = await build(good);
    expect(set.hasAdmin()).toBe(true);
    const scope = set.get('s_a');
    expect(scope.api !== 'optimizer' && scope.admin?.id).toBe('ad_s_a');
    expect(scope.api !== 'optimizer' && scope.admin?.gateway).toBe('production');

    const skipped: Array<[string, string]> = [];
    // Sealed for another row: cannot be opened here.
    const moved = await sealAdminKeyPair(ring, 'elsewhere', {
      apiKey: 'lb-test-admin-key-0001',
      privateKey: keys.privatePem,
    });
    expect((await build(moved, skipped)).hasAdmin()).toBe(false);
    // Opens, but the private key is not PKCS#8.
    const bad = await sealAdminKeyPair(ring, 'ad_s_a', {
      apiKey: 'lb-test-admin-key-0001',
      privateKey: 'x'.repeat(100),
    });
    expect((await build(bad, skipped)).hasAdmin()).toBe(false);
    expect(skipped).toEqual([
      ['s_a', 'key'],
      ['s_a', 'invalid'],
    ]);
  });

  it('gives a personal scope no admin credential', async () => {
    const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const mine: MemberScopeRow = {
      id: 'ms1',
      userId: 'u1',
      name: 'mine',
      config: JSON.stringify({ ...commerceConfig, admin: { gateway: 'production' } }),
      sealed: await seal(ring, 'member-scope', 'ms1', 'lb-test-key-mine-0001'),
      hint: '…0001',
      status: 'unknown',
      statusCode: null,
      checkedAt: null,
      createdAt: 0,
      updatedAt: 0,
    };
    const access = resolve({
      ...withAdmin([]),
      workspace: workspace({ groups: ['core', 'admin'], memberScopes: true }),
      memberScopes: [mine],
    });
    expect(access.toolNames).not.toContain('test_admin_tool');
  });
});
