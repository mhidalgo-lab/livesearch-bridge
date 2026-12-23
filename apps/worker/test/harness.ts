// SPDX-License-Identifier: Apache-2.0
// Test harness of the Worker: builds the real bundle (the same `wrangler deploy --dry-run` as `pnpm build`, into a
// scratch directory) and runs it in Miniflare (workerd) with a D1 database, no Node compatibility flag, and every
// upstream request routed to the fake Live Search. Node-only: test code, outside the web-runtime sources.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KeyRing, parseMasterKeys } from '@livesearch-bridge/auth';
import type { FetchLike } from '@livesearch-bridge/core';
import { createSqlStorage, type Storage } from '@livesearch-bridge/storage';
import { createD1Driver } from '@livesearch-bridge/storage-d1';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { FAKE_API_KEY, FakeLiveSearch } from '../../../packages/core/test/harness/index.ts';
import { randomKey, randomSecret } from './keys.ts';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMPATIBILITY_DATE = '2026-12-01';

let built: Promise<{ dir: string; script: string }> | undefined;

/** The bundle, built once per test file. */
export function bundle(): Promise<{ dir: string; script: string }> {
  built ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-worker-'));
    execFileSync(join(APP_DIR, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--outdir', dir], {
      cwd: APP_DIR,
      stdio: 'pipe',
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' },
    });
    return { dir, script: join(dir, 'index.js') };
  })();
  return built;
}

export async function removeBundle(): Promise<void> {
  if (built === undefined) return;
  const { dir } = await built;
  rmSync(dir, { recursive: true, force: true });
}

export { randomKey, randomSecret };

export interface StartOptions {
  /** Lowers a Rate Limiting binding's limit so a test reaches it quickly. */
  readonly rateLimits?: Partial<Record<keyof typeof DEFAULT_RATE_LIMITS, number>>;
  /**
   * Send the fake its own key whatever key the Worker used upstream (the stored keys of the isolation world are
   * synthetic strings). Every key the Worker sent is still recorded in `upstreamKeys`.
   */
  readonly rewriteKeys?: boolean;
  /**
   * Give every request its own `CF-Connecting-IP` (unless the test set one), as many clients would. The failure
   * throttle keys on the client address, and the matrix sends thousands of refusals; the throttle has its own tests.
   */
  readonly distinctClients?: boolean;
  /** Requests for this host go here instead of to the fake Live Search (a telemetry collector). */
  readonly collector?: { readonly host: string; readonly fetch: FetchLike };
}

export interface WorkerHarness {
  readonly mf: Miniflare;
  readonly fake: FakeLiveSearch;
  /** The same D1 database as the Worker sees, through the shared storage (seed and inspect from the test). */
  readonly storage: Storage;
  /** A ring over the Worker's own master keys, for sealing values the Worker must open. */
  readonly ring: KeyRing;
  /** Every `X-Api-Key` an upstream request carried, in order. */
  readonly upstreamKeys: string[];
  /** Console lines the Worker wrote (the platform's own lines included). */
  readonly logLines: string[];
  /** Triggers the cron handler through the platform, as a cron trigger would. */
  scheduled(cron?: string): Promise<{ outcome: string }>;
  /** Variables and secrets this instance was started with. */
  readonly vars: Record<string, string>;
  request(path: string, init?: RequestInit & { token?: string }): Promise<Response>;
  json<T = Record<string, unknown>>(
    path: string,
    init?: RequestInit & { token?: string },
  ): Promise<{ status: number; body: T }>;
  connect(
    workspace: string,
    token: string,
    mode?: 'legacy' | 'auto' | { pin: string },
    headers?: Record<string, string>,
  ): Promise<Client>;
  close(): Promise<void>;
}

/** The Rate Limiting bindings of `wrangler.jsonc`; a test overrides the limits it wants to reach quickly. */
export const DEFAULT_RATE_LIMITS = {
  RATE_LIMIT_TOKEN: 120,
  RATE_LIMIT_USER: 240,
  RATE_LIMIT_CREDENTIAL: 600,
  AUTH_FAILURES: 20,
  RATE_LIMIT_OAUTH: 60,
  RATE_LIMIT_OAUTH_REGISTER: 10,
} as const;

export async function startWorker(
  vars: Record<string, string> = {},
  options: StartOptions = {},
): Promise<WorkerHarness> {
  const { script, dir } = await bundle();
  const fake = new FakeLiveSearch();
  const all: Record<string, string> = { LB_MASTER_KEY: randomKey(), ...vars };
  const upstreamKeys: string[] = [];
  const logLines: string[] = [];
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      scriptPath: script,
      modulesRoot: dir,
      // No compatibility flags: the Worker must run without `nodejs_compat`.
      compatibilityDate: COMPATIBILITY_DATE,
      d1Databases: { DB: crypto.randomUUID() },
      // The bindings of wrangler.jsonc: six Rate Limiting namespaces and the SQLite-backed Durable Object.
      ratelimits: Object.fromEntries(
        Object.entries({ ...DEFAULT_RATE_LIMITS, ...options.rateLimits }).map(([name, limit], i) => [
          name,
          { namespace_id: String(1001 + i), simple: { limit, period: 60 as const } },
        ]),
      ),
      durableObjects: { RATE_LIMITER: { className: 'RateLimiterDO', useSQLite: true } },
      bindings: all,
      // Every upstream request goes to the fake, whatever host the Worker asked for.
      outboundService: async (request: Request) => {
        if (options.collector !== undefined && new URL(request.url).host === options.collector.host) {
          return options.collector.fetch(request.url, {
            method: request.method,
            headers: new Headers(request.headers),
            body: await request.text(),
          });
        }
        const headers = new Headers(request.headers);
        upstreamKeys.push(headers.get('x-api-key') ?? '');
        if (options.rewriteKeys === true && headers.has('x-api-key')) headers.set('x-api-key', FAKE_API_KEY);
        return fake.fetch(request.url, { method: request.method, headers, body: await request.text() });
      },
    }),
    // What the Worker writes to its console (the logger writes JSON lines there), kept instead of printed.
    handleStructuredLogs: (entry) => {
      logLines.push(entry.message);
    },
  });
  await mf.ready;
  const storage = createSqlStorage(createD1Driver((await mf.getD1Database('DB')) as never));
  // A deliberately invalid key (boot failure tests) has no ring; asking for one then is a test bug.
  const ring = await (async () =>
    KeyRing.fromKeys([...parseMasterKeys(all['LB_MASTER_KEY'] as string)]))().catch(() => undefined);
  const send = (url: string, init: RequestInit & { headers: Headers }): Promise<Response> => {
    if (options.distinctClients === true && !init.headers.has('cf-connecting-ip')) {
      const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
      init.headers.set('cf-connecting-ip', `10.${a}.${b}.${(c as number) | 1}`);
    }
    return mf.dispatchFetch(url, init as never) as unknown as Promise<Response>;
  };
  const request: WorkerHarness['request'] = async (path, init = {}) => {
    const { token, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    return send(`http://worker.test${path}`, { ...rest, headers });
  };
  const clients: Client[] = [];
  return {
    mf,
    fake,
    storage,
    get ring(): KeyRing {
      if (ring === undefined)
        throw new Error('The master key of this Worker is not valid, so it has no ring.');
      return ring;
    },
    upstreamKeys,
    logLines,
    async scheduled(cron = '0 * * * *') {
      const worker = await mf.getWorker();
      return worker.scheduled({ scheduledTime: new Date(), cron });
    },
    vars: all,
    request,
    async json(path, init) {
      const res = await request(path, init);
      const text = await res.text();
      return { status: res.status, body: (text === '' ? {} : JSON.parse(text)) as never };
    },
    async connect(workspace, token, mode = 'legacy', headers = {}) {
      const transport = new StreamableHTTPClientTransport(new URL(`http://worker.test/mcp/${workspace}`), {
        requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
        fetch: (url, init) => send(String(url), { ...init, headers: new Headers(init?.headers) }),
      });
      const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode } });
      await client.connect(transport);
      clients.push(client);
      return client;
    },
    async close() {
      await Promise.allSettled(clients.map((c) => c.close()));
      await mf.dispose();
    },
  };
}
