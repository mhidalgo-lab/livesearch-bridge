// SPDX-License-Identifier: Apache-2.0
// A team server in memory: SQLite `:memory:`, the fake Live Search behind a loopback `FetchLike`, a controllable clock
// and the official MCP client talking to `app.fetch` (no network anywhere).

import { FailureThrottle, KeyRing } from '@livesearch-bridge/auth';
import {
  CORE_TOOLS,
  createLogger,
  DEFAULT_LIMITS,
  type FetchLike,
  type Logger,
  type ToolDefinition,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import {
  createSqlStorage,
  type SqlDriver,
  type SqlStatement,
  type Storage,
} from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Hono } from 'hono';
import { FakeLiveSearch } from '../../core/test/harness/index.ts';
import {
  type AppDeps,
  type AppEnv,
  type AuthFailureThrottle,
  type AuthPageRenderer,
  adminRoutes,
  createApp,
  createTokenBucketLimiter,
  identityFrom,
  memoryFailureThrottle,
  type RateLimiter,
} from '../src/index.ts';
import {
  eventually,
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  GROUPS,
  noAudit,
  type Seeders,
  seeders,
  type Target,
  text,
} from './common.ts';

export { eventually, FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE, GROUPS, noAudit, text };

export const HOST = 'localhost:8787';

export interface HarnessOptions {
  readonly rateLimiter?: RateLimiter;
  readonly throttle?: AuthFailureThrottle;
  /** Mounts the bootstrap route (ADR-0016). */
  readonly bootstrapSecret?: string;
  readonly anyHost?: boolean;
  readonly cache?: boolean;
  readonly cacheMaxBytes?: number;
  readonly allowedOrigins?: readonly string[];
  readonly trustProxy?: boolean;
  readonly hardCallBudget?: number;
  /** The tool catalogue (default `CORE_TOOLS`); a test adds a synthetic tool to it. */
  readonly tools?: readonly ToolDefinition[];
  /** Upstream requests one HTTP request may make (the Worker's plan ceiling). */
  readonly requestBudget?: number;
  readonly adminRoutes?: Hono<AppEnv>;
  /** Mount the real admin API at `/admin/v1` (same storage, key ring and loopback upstream as the rest). */
  readonly admin?: boolean;
  readonly clientAddress?: AppDeps['clientAddress'];
  /** `LB_*` sign-in settings (ADR-0017); the panel and `/auth` exist when they name a provider or token sign-in. */
  readonly identityEnv?: Readonly<Record<string, string>>;
  /** The fetch identity requests use (a fake provider). */
  readonly identityFetch?: FetchLike;
  /** The fetch client metadata documents (CIMD) are read with (a fake client host). */
  readonly oauthFetch?: FetchLike;
  readonly panel?: Hono<AppEnv>;
  readonly authPages?: AuthPageRenderer;
  /** The upstream (default a read-only fake); the write tests pass a writable one. */
  readonly fake?: FakeLiveSearch;
  readonly writesPerHour?: number;
  /** MCP tasks (ADR-0025) as `serve` runs them, with this limit per task; default off. */
  readonly tasks?: { readonly maxRunMs?: number };
  readonly apps?: boolean;
  /** Awaited before an upstream request is answered; it sees the request's signal. */
  readonly upstreamGate?: (signal: AbortSignal | undefined) => Promise<void>;
  /** Search quality monitors (ADR-0022): their tools and routes are on. */
  readonly monitors?: boolean;
  /** `LB_WEBHOOK_HOSTS` of the admin API. */
  readonly webhookHosts?: readonly string[];
}

export interface Harness extends Seeders {
  readonly app: Hono<AppEnv>;
  readonly storage: Storage;
  /** One raw statement, for a state the storage itself refuses to write. */
  sql(statement: SqlStatement): Promise<unknown>;
  readonly ring: KeyRing;
  readonly fake: FakeLiveSearch;
  /** Every upstream request's `X-Api-Key` header, in order. */
  readonly upstreamKeys: string[];
  readonly logLines: string[];
  /** Database queries made so far (a batch counts as one, as on D1). */
  queries(): number;
  readonly clock: { now(): number; advance(ms: number): void };
  setUpstreamKey(key: string | undefined): void;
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
  const fake = options.fake ?? new FakeLiveSearch();
  const upstreamKeys: string[] = [];
  let upstreamKey: string | undefined = FAKE_API_KEY;
  // The loopback upstream: records the key each request carried and lets a test make the fake accept any key.
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = new Headers(init.headers);
    upstreamKeys.push(headers.get('x-api-key') ?? '');
    await options.upstreamGate?.(init.signal ?? undefined);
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
  const rateLimiter =
    options.rateLimiter ??
    createTokenBucketLimiter({ perMinute: { token: 1000, user: 2000, credential: 1000 } });
  const identityForAdmin = options.identityEnv === undefined ? undefined : identityFrom(options.identityEnv);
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
          tools: options.tools ?? CORE_TOOLS,
          rateLimiter,
          ...(options.monitors === true ? { monitors: { webhookHosts: options.webhookHosts ?? [] } } : {}),
          ...(identityForAdmin === undefined
            ? {}
            : {
                oauth: {
                  enabled: identityForAdmin.oauth.enabled,
                  metadataHosts: identityForAdmin.oauth.metadataHosts,
                },
              }),
        })
      : undefined);
  const identity = options.identityEnv === undefined ? undefined : identityFrom(options.identityEnv);
  const app = createApp({
    storage,
    ring,
    fetch: fetchImpl,
    clock,
    random: webCryptoRandom,
    logger,
    tools: options.tools ?? CORE_TOOLS,
    ...(options.monitors === undefined ? {} : { monitors: options.monitors }),
    limits: { ...DEFAULT_LIMITS, callBudget: options.hardCallBudget ?? 20 },
    ...(options.requestBudget === undefined ? {} : { requestBudget: options.requestBudget }),
    concurrency: 5,
    cache: options.cache ?? false,
    ...(options.cacheMaxBytes === undefined ? {} : { cacheMaxBytes: options.cacheMaxBytes }),
    allowedHosts: [HOST],
    allowedOrigins: options.allowedOrigins ?? [],
    trustProxy: options.trustProxy ?? false,
    ...(options.clientAddress === undefined ? {} : { clientAddress: options.clientAddress }),
    rateLimiter,
    throttle: options.throttle ?? memoryFailureThrottle(new FailureThrottle()),
    ...(options.bootstrapSecret === undefined ? {} : { bootstrapSecret: options.bootstrapSecret }),
    version: 'test',
    ...(options.writesPerHour === undefined ? {} : { writesPerHour: options.writesPerHour }),
    ...(admin === undefined ? {} : { adminRoutes: admin }),
    ...(options.tasks === undefined
      ? {}
      : {
          tasks: {
            defer: () => (work: Promise<unknown>) => void work,
            ...(options.tasks.maxRunMs === undefined ? {} : { maxRunMs: options.tasks.maxRunMs }),
          },
        }),
    ...(options.apps === undefined ? {} : { apps: options.apps }),
    ...(identity === undefined ? {} : { identity }),
    ...(options.identityFetch === undefined ? {} : { identityFetch: options.identityFetch }),
    ...(options.oauthFetch === undefined ? {} : { oauthFetch: options.oauthFetch }),
    ...(options.panel === undefined ? {} : { panel: options.panel }),
    ...(options.authPages === undefined ? {} : { authPages: options.authPages }),
  });

  const clients: Client[] = [];
  const seed = seeders(storage, ring, clock);

  const request: Harness['request'] = async (path, init = {}) => {
    const { token, host, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (host !== null && !headers.has('host')) headers.set('host', host ?? HOST);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    return app.fetch(new Request(`http://${HOST}${path}`, { ...rest, headers }));
  };

  return {
    sql: (statement) => driver.run(statement),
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
    ...seed,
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

/**
 * The in-process target: SQLite in memory, the app called directly. Limits are far above what the matrix sends and the
 * admin API is mounted, as in the other targets (their rate limiters and failure throttles are not under test there).
 */
export const nodeTarget: Target = {
  name: 'node',
  async make(options = {}) {
    return makeHarness({
      admin: true,
      monitors: true,
      throttle: memoryFailureThrottle(new FailureThrottle({ limit: 1_000_000 })),
      rateLimiter: createTokenBucketLimiter({
        perMinute: { token: 100_000, user: 100_000, credential: 100_000 },
      }),
      ...options,
    });
  },
};
