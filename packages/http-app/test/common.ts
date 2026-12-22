// SPDX-License-Identifier: Apache-2.0
// What every target of the HTTP suites shares (the in-process Node app and the built Worker in Miniflare): the target
// contract, seed helpers over a `Storage`, and small test utilities. No Node-only import here, so a suite written
// against a `Target` runs unchanged in either.
import { generateToken, type KeyRing, seal, tokenExpiry } from '@livesearch-bridge/auth';
import type { NewAuditRow, Role, Storage, WorkspaceRow } from '@livesearch-bridge/storage';
import type { Client } from '@modelcontextprotocol/client';
import type { Hono } from 'hono';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  type FakeLiveSearch,
} from '../../core/test/harness/index.ts';
import type { AppEnv } from '../src/index.ts';

export { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE };

export const GROUPS = ['core', 'search', 'catalog', 'diagnostics'];

export const noAudit = (): { audit: NewAuditRow } => ({
  audit: {
    at: 0,
    requestId: 'seed',
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin',
    name: 'seed',
    target: null,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: 'ok',
    keyFingerprint: null,
  },
});

export function text(result: unknown): string {
  return ((result as { content: Array<{ text: string }> }).content[0] as { text: string }).text;
}

/** Waits until `check` returns a value (audit rows are written as the call finishes). */
export async function eventually<T>(check: () => Promise<T | undefined>, tries = 50): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not met');
}

/** What a suite may ask of a target when it starts one. Everything else is the target's own default. */
export interface TargetOptions {
  /** The response cache (default off: most cases count upstream requests). */
  readonly cache?: boolean;
  /** Mounts the bootstrap route. */
  readonly bootstrapSecret?: string;
  readonly hardCallBudget?: number;
}

export interface Seeders {
  addUser(id: string, role?: Role, scope?: 'mcp' | 'admin'): Promise<string>;
  /** A stored workspace with one scope on the fake store, granted to `userId`. */
  addWorkspace(name: string, userId: string, patch?: Partial<WorkspaceRow>): Promise<WorkspaceRow>;
}

/** The part of a running server a suite uses, whichever host it runs on. */
export interface TargetHarness extends Seeders {
  readonly storage: Storage;
  readonly ring: KeyRing;
  readonly fake: FakeLiveSearch;
  /** Every upstream request's `X-Api-Key` header, in order, as the server sent it. */
  readonly upstreamKeys: string[];
  readonly logLines: string[];
  readonly clock: { now(): number };
  /** The Hono app, where the host runs it in this process (for route-table checks); absent in a Worker. */
  readonly app?: Hono<AppEnv>;
  request(path: string, init?: RequestInit & { token?: string; host?: string | null }): Promise<Response>;
  connect(
    workspace: string,
    token: string,
    mode?: 'legacy' | 'auto' | { pin: string },
    headers?: Record<string, string>,
  ): Promise<Client>;
  close(): Promise<void>;
}

/** A host the suites run against: `make` gives a server with an empty database, upstream routed to the fake. */
export interface Target {
  readonly name: string;
  make(options?: TargetOptions): Promise<TargetHarness>;
}

export function seeders(storage: Storage, ring: KeyRing, clock: { now(): number }): Seeders {
  return {
    async addUser(id, role = 'member', scope = 'mcp') {
      if ((await storage.getUser(id)) === undefined) {
        await storage.createUser(
          { id, email: null, name: id, role, disabledAt: null, createdAt: clock.now() },
          noAudit(),
        );
      }
      const gen = await generateToken();
      await storage.createToken(
        {
          id: scope === 'mcp' ? `tok_${id}` : `tok_${id}_${scope}`,
          userId: id,
          name: 'test',
          scope,
          prefix: gen.prefix,
          hash: gen.hash,
          createdAt: clock.now(),
          expiresAt: tokenExpiry(clock.now()),
          lastUsedAt: null,
          revokedAt: null,
          issuedBy: id,
        },
        noAudit(),
      );
      return gen.token;
    },
    async addWorkspace(name, userId, patch = {}) {
      const now = clock.now();
      const credId = `cr_${name}`;
      await storage.createCredential(
        {
          id: credId,
          name: credId,
          kind: 'storefront-key',
          sealed: await seal(ring, 'storefront-key', credId, FAKE_API_KEY),
          hint: '…0001',
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        noAudit(),
      );
      await storage.createScope(
        {
          id: `sc_${name}`,
          name: `scope-${name}`.slice(0, 32),
          config: JSON.stringify({
            environment: 'production',
            api: 'catalog-service',
            environmentId: FAKE_ENVIRONMENT_ID,
            ...FAKE_STORE,
            customerGroup: '0',
          }),
          credentialId: credId,
          createdAt: now,
          updatedAt: now,
        },
        noAudit(),
      );
      const workspace: WorkspaceRow = {
        id: `ws_${name}`,
        name,
        mode: 'stored',
        groups: GROUPS,
        tools: null,
        callBudget: 20,
        dailyQuota: null,
        defaultScope: null,
        memberScopes: false,
        disabledAt: null,
        createdAt: now,
        updatedAt: now,
        ...patch,
      };
      await storage.createWorkspace(workspace, [`sc_${name}`], noAudit());
      await storage.createGrant(
        {
          id: `gr_${name}_${userId}`,
          workspaceId: workspace.id,
          userId,
          scopes: null,
          groups: null,
          tools: null,
          callBudget: null,
          createdAt: now,
        },
        noAudit(),
      );
      return workspace;
    },
  };
}
