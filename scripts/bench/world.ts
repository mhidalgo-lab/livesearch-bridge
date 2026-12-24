// SPDX-License-Identifier: Apache-2.0
// A team server in memory for the benchmark: SQLite `:memory:`, the fake Live Search behind a loopback `FetchLike`, one
// user with one stored workspace. Like the test harness of http-app, without the MCP client (which needs no network and
// would pull third-party sources into a run with `--conditions=source`).
import { FailureThrottle, generateToken, KeyRing, seal, tokenExpiry } from '../../packages/auth/src/index.ts';
import { CORE_TOOLS, createLogger, DEFAULT_LIMITS, webCryptoRandom } from '../../packages/core/src/index.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FakeLiveSearch,
} from '../../packages/core/test/harness/index.ts';
import {
  createApp,
  createTokenBucketLimiter,
  memoryFailureThrottle,
} from '../../packages/http-app/src/index.ts';
import { createSqlStorage, type Storage } from '../../packages/storage/src/index.ts';
import { openSqlite } from '../../packages/storage-sqlite/src/index.ts';

export interface BenchWorld {
  readonly fake: FakeLiveSearch;
  readonly token: string;
  /** One JSON-RPC request to the workspace endpoint; resolves to the status and body text. */
  post(body: unknown): Promise<{ status: number; text: string }>;
  close(): Promise<void>;
}

/** One user, one device token and one stored workspace `main`, in a migrated database. Returns the token. */
export async function seedWorld(storage: Storage, ring: KeyRing): Promise<string> {
  const now = Date.now();
  const audit = {
    audit: {
      at: now,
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
    },
  };
  await storage.createUser(
    { id: 'u1', email: null, name: 'u1', role: 'member', disabledAt: null, createdAt: now },
    audit,
  );
  const gen = await generateToken();
  await storage.createToken(
    {
      id: 'tok1',
      userId: 'u1',
      name: 'bench',
      scope: 'mcp',
      prefix: gen.prefix,
      hash: gen.hash,
      createdAt: now,
      expiresAt: tokenExpiry(now),
      lastUsedAt: null,
      revokedAt: null,
    },
    audit,
  );
  await storage.createCredential(
    {
      id: 'cr1',
      name: 'cr1',
      kind: 'storefront-key',
      sealed: await seal(ring, 'storefront-key', 'cr1', FAKE_API_KEY),
      hint: '...0001',
      status: 'unknown',
      statusCode: null,
      checkedAt: null,
      createdAt: now,
      updatedAt: now,
    },
    audit,
  );
  await storage.createScope(
    {
      id: 'sc1',
      name: 'main-scope',
      config: JSON.stringify({
        environment: 'production',
        api: 'catalog-service',
        environmentId: FAKE_ENVIRONMENT_ID,
        ...FAKE_STORE,
        customerGroup: '0',
      }),
      credentialId: 'cr1',
      createdAt: now,
      updatedAt: now,
    },
    audit,
  );
  await storage.createWorkspace(
    {
      id: 'ws1',
      name: 'main',
      mode: 'stored',
      groups: ['core', 'search', 'catalog', 'diagnostics'],
      tools: null,
      callBudget: 20,
      dailyQuota: null,
      defaultScope: null,
      memberScopes: false,
      disabledAt: null,
      createdAt: now,
      updatedAt: now,
    },
    ['sc1'],
    audit,
  );
  await storage.createGrant(
    {
      id: 'gr1',
      workspaceId: 'ws1',
      userId: 'u1',
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
      createdAt: now,
    },
    audit,
  );
  return gen.token;
}

export async function makeWorld(): Promise<BenchWorld> {
  const storage = createSqlStorage(openSqlite(':memory:'));
  await storage.migrate();
  const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
  const fake = new FakeLiveSearch();
  const now = Date.now();
  const app = createApp({
    storage,
    ring,
    fetch: (url, init) => fake.fetch(url, init),
    clock: { now: () => now },
    random: webCryptoRandom,
    logger: createLogger({ level: 'error', sink: () => undefined }),
    tools: CORE_TOOLS,
    limits: { ...DEFAULT_LIMITS, callBudget: 20 },
    concurrency: 5,
    cache: false,
    allowedHosts: ['bench.test'],
    allowedOrigins: [],
    trustProxy: false,
    // A benchmark is not a rate limit test: lift the buckets so a long run is never refused.
    rateLimiter: createTokenBucketLimiter({
      perMinute: { token: 10_000_000, user: 10_000_000, credential: 10_000_000 },
    }),
    throttle: memoryFailureThrottle(new FailureThrottle()),
    version: 'bench',
  });

  const token = await seedWorld(storage, ring);
  return {
    fake,
    token,
    async post(body) {
      const res = await app.fetch(
        new Request('http://bench.test/mcp/main', {
          method: 'POST',
          headers: {
            host: 'bench.test',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify(body),
        }),
      );
      return { status: res.status, text: await res.text() };
    },
    close: () => storage.close(),
  };
}
