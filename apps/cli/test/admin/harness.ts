// SPDX-License-Identifier: Apache-2.0
// A real SQLite database, the real admin routes and the fake Live Search through a loopback fetch: no network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeyRing } from '@livesearch-bridge/auth';
import { CORE_TOOLS, silentLogger, systemClock, webCryptoRandom } from '@livesearch-bridge/core';
import { type AppEnv, adminRoutes } from '@livesearch-bridge/http-app';
import { createSqlStorage, type Storage, type UserRow } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { Hono } from 'hono';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
} from '../../../../packages/core/test/harness/catalog.ts';
import { FakeLiveSearch, type FakeOptions } from '../../../../packages/core/test/harness/fake-livesearch.ts';

export { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE, FakeLiveSearch };

export const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'lb-admin-'));
}

export const audit = (name: string): Parameters<Storage['createUser']>[1] => ({
  audit: {
    at: 1,
    requestId: 'seed',
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin',
    name,
    target: null,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: 'ok',
    keyFingerprint: null,
  },
});

export interface Harness {
  readonly storage: Storage;
  readonly fake: FakeLiveSearch;
  readonly users: Record<'owner' | 'admin' | 'member' | 'member2', UserRow>;
  /** Calls the admin API as one of the seeded users. */
  api(
    as: keyof Harness['users'] | undefined,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any; text: string }>;
  close(): Promise<void>;
}

export async function harness(fakeOptions: FakeOptions = {}): Promise<Harness> {
  const dir = tempDir();
  const driver = openSqlite(join(dir, 'api.db'));
  const storage = createSqlStorage(driver);
  await storage.migrate();
  const users = {} as Record<'owner' | 'admin' | 'member' | 'member2', UserRow>;
  for (const [key, role] of [
    ['owner', 'owner'],
    ['admin', 'admin'],
    ['member', 'member'],
    ['member2', 'member'],
  ] as const) {
    const user: UserRow = {
      id: `user-${key}`,
      email: `${key}@example.com`,
      name: key,
      role,
      disabledAt: null,
      createdAt: 1,
    };
    await storage.createUser(user, audit('seed'));
    users[key] = user;
  }
  const fake = new FakeLiveSearch(fakeOptions);
  const ring = await KeyRing.fromKeys([new Uint8Array(32).fill(7)]);
  const routes = adminRoutes({
    storage,
    ring,
    fetch: fake.fetch,
    clock: systemClock,
    random: webCryptoRandom,
    logger: silentLogger,
    tools: CORE_TOOLS,
  });
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('requestId', crypto.randomUUID());
    const who = c.req.header('x-test-user') as keyof typeof users | undefined;
    if (who !== undefined) {
      const user = (await storage.getUser(`user-${who}`)) as UserRow;
      c.set('principal', {
        user,
        via: 'token',
        token: {
          id: `tok-${who}`,
          userId: user.id,
          name: 'test',
          scope: 'admin',
          prefix: 'aaaaaaaa',
          hash: '',
          createdAt: 1,
          expiresAt: 9e15,
          lastUsedAt: null,
          revokedAt: null,
        },
        issuerTrusted: true,
      });
    }
    await next();
  });
  app.route('/admin/v1', routes);
  return {
    storage,
    fake,
    users,
    async api(as, method, path, body) {
      const res = await app.fetch(
        new Request(`http://localhost/admin/v1${path}`, {
          method,
          headers: {
            ...(as === undefined ? {} : { 'x-test-user': as }),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
        }),
      );
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text === '' ? undefined : JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      return { status: res.status, body: parsed, text };
    },
    async close() {
      await storage.close();
      removeDir(dir);
    },
  };
}

export const SCOPE_CONFIG = {
  api: 'search',
  environment: 'production',
  environmentId: FAKE_ENVIRONMENT_ID,
  ...FAKE_STORE,
  customerGroup: '0',
};
