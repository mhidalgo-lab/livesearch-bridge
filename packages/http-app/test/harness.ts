// SPDX-License-Identifier: Apache-2.0
// A team server in memory: SQLite `:memory:`, the fake Live Search behind a loopback `FetchLike`, a controllable clock
// and the official MCP client talking to `app.fetch` (no network anywhere).

import { FailureThrottle, generateToken, KeyRing, seal, tokenExpiry } from '@livesearch-bridge/auth';
import {
  CORE_TOOLS,
  createLogger,
  DEFAULT_LIMITS,
  type FetchLike,
  type Logger,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import {
  createSqlStorage,
  type NewAuditRow,
  type Role,
  type SqlDriver,
  type SqlStatement,
  type Storage,
  type WorkspaceRow,
} from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Hono } from 'hono';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FakeLiveSearch,
} from '../../core/test/harness/index.ts';
import {
  type AppDeps,
  type AppEnv,
  type AuthFailureThrottle,
  adminRoutes,
  createApp,
  createTokenBucketLimiter,
  memoryFailureThrottle,
  type RateLimiter,
} from '../src/index.ts';

export { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE };

export const HOST = 'localhost:8787';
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

export interface HarnessOptions {
  readonly rateLimiter?: RateLimiter;
  readonly throttle?: AuthFailureThrottle;
  /** Mounts the bootstrap route (ADR-0016). */
  readonly bootstrapSecret?: string;
  readonly anyHost?: boolean;
  readonly cache?: boolean;
  readonly allowedOrigins?: readonly string[];
  readonly trustProxy?: boolean;
  readonly hardCallBudget?: number;
  /** Upstream requests one HTTP request may make (the Worker's plan ceiling). */
  readonly requestBudget?: number;
  readonly adminRoutes?: Hono<AppEnv>;
  /** Mount the real admin API at `/admin/v1` (same storage, key ring and loopback upstream as the rest). */
  readonly admin?: boolean;
  readonly clientAddress?: AppDeps['clientAddress'];
}

export interface Harness {
  readonly app: Hono<AppEnv>;
  readonly storage: Storage;
  readonly ring: KeyRing;
  readonly fake: FakeLiveSearch;
  /** Every upstream request's `X-Api-Key` header, in order. */
  readonly upstreamKeys: string[];
  readonly logLines: string[];
  /** Database queries made so far (a batch counts as one, as on D1). */
  queries(): number;
  readonly clock: { now(): number; advance(ms: number): void };
  setUpstreamKey(key: string | undefined): void;
  addUser(id: string, role?: Role, scope?: 'mcp' | 'admin'): Promise<string>;
  /** A stored workspace with one scope on the fake store, granted to `userId`. */
  addWorkspace(name: string, userId: string, patch?: Partial<WorkspaceRow>): Promise<WorkspaceRow>;
  request(path: string, init?: RequestInit & { token?: string; host?: string | null }): Promise<Response>;
  connect(
    workspace: string,
    token: string,
    mode?: 'legacy' | 'auto' | { pin: string },
    headers?: Record<string, string>,
  ): Promise<Client>;
  close(): Promise<void>;
}

export async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const sqlite = openSqlite(':memory:');
  let queryCount = 0;
  // Counts what D1 would count: every statement is one query and a batch is one query.
  const driver: SqlDriver = {
    all: <T>(s: SqlStatement) => sqlite.all<T>(s).finally(() => queryCount++),
    run: (s) => sqlite.run(s).finally(() => queryCount++),
    batch: (s) => sqlite.batch(s).finally(() => queryCount++),
    close: () => sqlite.close(),
  };
  const storage = createSqlStorage(driver);
  await storage.migrate();
  const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
  const fake = new FakeLiveSearch();
  const upstreamKeys: string[] = [];
  let upstreamKey: string | undefined = FAKE_API_KEY;
  // The loopback upstream: records the key each request carried and lets a test make the fake accept any key.
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = new Headers(init.headers);
    upstreamKeys.push(headers.get('x-api-key') ?? '');
    if (upstreamKey !== undefined && headers.has('x-api-key')) headers.set('x-api-key', upstreamKey);
    return fake.fetch(url, { ...init, headers });
  };
  let t = Date.now();
  const clock = {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
  const logLines: string[] = [];
  const logger: Logger = createLogger({ level: 'debug', sink: (line) => logLines.push(line) });
  const admin =
    options.adminRoutes ??
    (options.admin === true
      ? adminRoutes({
          storage,
          ring,
          fetch: fetchImpl,
          clock,
          random: webCryptoRandom,
          logger,
          tools: CORE_TOOLS,
        })
      : undefined);
  const app = createApp({
    storage,
    ring,
    fetch: fetchImpl,
    clock,
    random: webCryptoRandom,
    logger,
    tools: CORE_TOOLS,
    limits: { ...DEFAULT_LIMITS, callBudget: options.hardCallBudget ?? 20 },
    ...(options.requestBudget === undefined ? {} : { requestBudget: options.requestBudget }),
    concurrency: 5,
    cache: options.cache ?? false,
    allowedHosts: [HOST],
    allowedOrigins: options.allowedOrigins ?? [],
    trustProxy: options.trustProxy ?? false,
    ...(options.clientAddress === undefined ? {} : { clientAddress: options.clientAddress }),
    rateLimiter:
      options.rateLimiter ??
      createTokenBucketLimiter({ perMinute: { token: 1000, user: 2000, credential: 1000 } }),
    throttle: options.throttle ?? memoryFailureThrottle(new FailureThrottle()),
    ...(options.bootstrapSecret === undefined ? {} : { bootstrapSecret: options.bootstrapSecret }),
    version: 'test',
    ...(admin === undefined ? {} : { adminRoutes: admin }),
  });

  const clients: Client[] = [];
  const tokens = new Map<string, string>();

  const request: Harness['request'] = async (path, init = {}) => {
    const { token, host, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (host !== null && !headers.has('host')) headers.set('host', host ?? HOST);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    return app.fetch(new Request(`http://${HOST}${path}`, { ...rest, headers }));
  };

  return {
    app,
    storage,
    ring,
    fake,
    upstreamKeys,
    logLines,
    queries: () => queryCount,
    clock,
    setUpstreamKey: (key) => {
      upstreamKey = key;
    },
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
        },
        noAudit(),
      );
      tokens.set(id, gen.token);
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
    request,
    async connect(workspace, token, mode = 'legacy', headers = {}) {
      const transport = new StreamableHTTPClientTransport(new URL(`http://${HOST}/mcp/${workspace}`), {
        requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
        fetch: async (url, init) => {
          const h = new Headers(init?.headers);
          h.set('host', HOST);
          return app.fetch(new Request(url, { ...init, headers: h }));
        },
      });
      const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode } });
      await client.connect(transport);
      clients.push(client);
      return client;
    },
    async close() {
      await Promise.allSettled(clients.map((c) => c.close()));
      await storage.close();
    },
  };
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

export function text(result: unknown): string {
  return ((result as { content: Array<{ text: string }> }).content[0] as { text: string }).text;
}
