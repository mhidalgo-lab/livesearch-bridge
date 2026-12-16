// SPDX-License-Identifier: Apache-2.0
// The world the isolation tests (P3-14) run in: seven users, four workspaces, three stored credentials, and a way to
// give any user any of five grant shapes on any workspace. Nothing here is a real key: every key is a synthetic string.
import { generateToken, seal, tokenExpiry } from '@livesearch-bridge/auth';
import type { GrantRow, Role, UserRow, WorkspaceRow } from '@livesearch-bridge/storage';
import { FAKE_ENVIRONMENT_ID, FAKE_STORE, GROUPS, noAudit, type TargetHarness } from './common.ts';

/** Stored keys, one per credential. A leak of any of them anywhere is a failure. */
export const KEYS = {
  north: 'lb-test-key-north-0001',
  south: 'lb-test-key-south-0002',
  spare: 'lb-test-key-spare-0003',
  unused: 'lb-test-key-unused-0005',
} as const;
/** The key a pass-through caller brings. */
export const CALLER_KEY = 'lb-test-key-caller-0004';
export const CALLER_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'LB-Api-Key': CALLER_KEY,
  'LB-Environment-Id': FAKE_ENVIRONMENT_ID,
});

export type UserState = 'ok' | 'disabled' | 'revoked-token' | 'expired-token';
export interface UserSpec {
  readonly id: string;
  readonly role: Role;
  readonly state: UserState;
}
export const USERS: readonly UserSpec[] = [
  { id: 'owner', role: 'owner', state: 'ok' },
  { id: 'admin', role: 'admin', state: 'ok' },
  { id: 'membera', role: 'member', state: 'ok' },
  { id: 'memberb', role: 'member', state: 'ok' },
  { id: 'disabled', role: 'member', state: 'disabled' },
  { id: 'revoked', role: 'member', state: 'revoked-token' },
  { id: 'expired', role: 'member', state: 'expired-token' },
];

export type GrantShape = 'none' | 'full' | 'scopes' | 'tools' | 'budget';
export const GRANT_SHAPES: readonly GrantShape[] = ['none', 'full', 'scopes', 'tools', 'budget'];
export const NARROW_TOOLS = ['whoami', 'search_products', 'get_product'] as const;
export const NARROW_BUDGET = 3;

export interface WorkspaceSpec {
  readonly name: string;
  readonly mode: 'stored' | 'pass-through';
  readonly disabled: boolean;
  /** Scopes the workspace holds in storage. */
  readonly scopes: readonly string[];
  /** What a caller may reach with a full grant. */
  readonly reachable: readonly string[];
}
// W1 two scopes on one credential; W2 one scope on another; W3 pass-through (it even has a stored scope attached, which
// must stay unreachable); W4 disabled.
export const WORKSPACES: readonly WorkspaceSpec[] = [
  {
    name: 'ws-north',
    mode: 'stored',
    disabled: false,
    scopes: ['north-a', 'north-b'],
    reachable: ['north-a', 'north-b'],
  },
  { name: 'ws-south', mode: 'stored', disabled: false, scopes: ['south-a'], reachable: ['south-a'] },
  { name: 'ws-open', mode: 'pass-through', disabled: false, scopes: ['spare-d'], reachable: ['default'] },
  { name: 'ws-off', mode: 'stored', disabled: true, scopes: ['north-a'], reachable: ['north-a'] },
];
/** Every scope name that exists on the server, plus one that does not. */
export const ALL_SCOPES = ['north-a', 'north-b', 'south-a', 'spare-d'] as const;
export const MISSING_SCOPE = 'nowhere-z';

export interface World {
  readonly h: TargetHarness;
  /** `mcp` tokens, one per user. */
  readonly tokens: Map<string, string>;
  /** `admin` tokens, for the live owner and admin users only (members cannot hold one). */
  readonly adminTokens: Map<string, string>;
  readonly tokenIds: Map<string, string>;
  /** Replaces whatever grant `userId` holds on the workspace with one of the five shapes. */
  setGrant(userId: string, workspace: string, shape: GrantShape): Promise<void>;
}

const BASE_CONFIG = {
  environment: 'production',
  api: 'catalog-service',
  environmentId: FAKE_ENVIRONMENT_ID,
  ...FAKE_STORE,
};

export async function seedWorld(h: TargetHarness): Promise<World> {
  const now = h.clock.now();
  const { storage, ring } = h;

  for (const [id, key] of [
    ['cr-north', KEYS.north],
    ['cr-south', KEYS.south],
    ['cr-spare', KEYS.spare],
    // Held by no scope: the one credential an admin can delete without a conflict.
    ['cr-unused', KEYS.unused],
  ] as const) {
    await storage.createCredential(
      {
        id,
        name: id,
        kind: 'storefront-key',
        sealed: await seal(ring, 'storefront-key', id, key),
        hint: `…${key.slice(-4)}`,
        status: 'unknown',
        statusCode: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      noAudit(),
    );
  }
  // north-a and south-a have the same configuration and differ only in the credential; north-b differs in the group.
  const scopes: Array<[string, string, string]> = [
    ['north-a', 'cr-north', '0'],
    ['north-b', 'cr-north', '1'],
    ['south-a', 'cr-south', '0'],
    ['spare-d', 'cr-spare', '0'],
  ];
  for (const [name, credentialId, customerGroup] of scopes) {
    await storage.createScope(
      {
        id: `sc-${name}`,
        name,
        config: JSON.stringify({ ...BASE_CONFIG, customerGroup }),
        credentialId,
        createdAt: now,
        updatedAt: now,
      },
      noAudit(),
    );
  }

  const tokens = new Map<string, string>();
  const adminTokens = new Map<string, string>();
  const tokenIds = new Map<string, string>();
  for (const spec of USERS) {
    const user: UserRow = {
      id: spec.id,
      email: `${spec.id}@example.com`,
      name: spec.id,
      role: spec.role,
      disabledAt: spec.state === 'disabled' ? now : null,
      createdAt: now,
    };
    await storage.createUser(user, noAudit());
    const gen = await generateToken();
    await storage.createToken(
      {
        id: `tok-${spec.id}`,
        userId: spec.id,
        name: 'matrix',
        scope: 'mcp',
        prefix: gen.prefix,
        hash: gen.hash,
        createdAt: now,
        expiresAt: spec.state === 'expired-token' ? now - 1000 : tokenExpiry(now),
        lastUsedAt: null,
        revokedAt: spec.state === 'revoked-token' ? now : null,
      },
      noAudit(),
    );
    tokens.set(spec.id, gen.token);
    tokenIds.set(spec.id, `tok-${spec.id}`);
    if (spec.role !== 'member' && spec.state === 'ok') {
      const admin = await generateToken();
      await storage.createToken(
        {
          id: `tok-admin-${spec.id}`,
          userId: spec.id,
          name: 'matrix admin',
          scope: 'admin',
          prefix: admin.prefix,
          hash: admin.hash,
          createdAt: now,
          expiresAt: tokenExpiry(now),
          lastUsedAt: null,
          revokedAt: null,
        },
        noAudit(),
      );
      adminTokens.set(spec.id, admin.token);
    }
  }

  const rows = new Map<string, WorkspaceRow>();
  for (const spec of WORKSPACES) {
    const row: WorkspaceRow = {
      id: `id-${spec.name}`,
      name: spec.name,
      mode: spec.mode,
      groups: GROUPS,
      tools: null,
      callBudget: 20,
      dailyQuota: null,
      defaultScope: null,
      memberScopes: false,
      disabledAt: spec.disabled ? now : null,
      createdAt: now,
      updatedAt: now,
    };
    rows.set(spec.name, row);
    await storage.createWorkspace(
      row,
      spec.scopes.map((s) => `sc-${s}`),
      noAudit(),
    );
  }

  const setGrant: World['setGrant'] = async (userId, workspace, shape) => {
    const ws = rows.get(workspace);
    const spec = WORKSPACES.find((w) => w.name === workspace);
    if (ws === undefined || spec === undefined) throw new Error(`no workspace ${workspace}`);
    for (const g of await storage.listGrants({ workspaceId: ws.id, userId })) {
      await storage.deleteGrant(g.id, noAudit());
    }
    if (shape === 'none') return;
    const grant: GrantRow = {
      id: `gr-${userId}-${workspace}`,
      workspaceId: ws.id,
      userId,
      // A pass-through workspace has no stored scopes to narrow; its "scopes" shape is the full one.
      scopes:
        shape === 'scopes' && spec.mode === 'stored' ? [spec.scopes[spec.scopes.length - 1] as string] : null,
      groups: null,
      tools: shape === 'tools' ? [...NARROW_TOOLS] : null,
      callBudget: shape === 'budget' ? NARROW_BUDGET : null,
      createdAt: now,
    };
    await storage.createGrant(grant, noAudit());
  };

  return { h, tokens, adminTokens, tokenIds, setGrant };
}
