// SPDX-License-Identifier: Apache-2.0
// Test harness of the Worker: builds the real bundle (the same `wrangler deploy --dry-run` as `pnpm build`, into a
// scratch directory) and runs it in Miniflare (workerd) with a D1 database, no Node compatibility flag, and every
// upstream request routed to the fake Live Search. Node-only: test code, outside the web-runtime sources.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { FakeLiveSearch } from '../../../packages/core/test/harness/index.ts';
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

export interface WorkerHarness {
  readonly mf: Miniflare;
  readonly fake: FakeLiveSearch;
  /** Variables and secrets this instance was started with. */
  readonly vars: Record<string, string>;
  request(path: string, init?: RequestInit & { token?: string }): Promise<Response>;
  json<T = Record<string, unknown>>(
    path: string,
    init?: RequestInit & { token?: string },
  ): Promise<{ status: number; body: T }>;
  connect(workspace: string, token: string): Promise<Client>;
  close(): Promise<void>;
}

/** The Rate Limiting bindings of `wrangler.jsonc`; a test overrides the limits it wants to reach quickly. */
export const DEFAULT_RATE_LIMITS = {
  RATE_LIMIT_TOKEN: 120,
  RATE_LIMIT_USER: 240,
  RATE_LIMIT_CREDENTIAL: 600,
  AUTH_FAILURES: 20,
} as const;

export interface StartOptions {
  readonly rateLimits?: Partial<Record<keyof typeof DEFAULT_RATE_LIMITS, number>>;
}

export async function startWorker(
  vars: Record<string, string> = {},
  options: StartOptions = {},
): Promise<WorkerHarness> {
  const { script, dir } = await bundle();
  const fake = new FakeLiveSearch();
  const all: Record<string, string> = { LB_MASTER_KEY: randomKey(), ...vars };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: script,
      modulesRoot: dir,
      // No compatibility flags: the Worker must run without `nodejs_compat`.
      compatibilityDate: COMPATIBILITY_DATE,
      d1Databases: { DB: crypto.randomUUID() },
      // The bindings of wrangler.jsonc: four Rate Limiting namespaces and the SQLite-backed Durable Object.
      ratelimits: Object.fromEntries(
        Object.entries({ ...DEFAULT_RATE_LIMITS, ...options.rateLimits }).map(([name, limit], i) => [
          name,
          { namespace_id: String(1001 + i), simple: { limit, period: 60 as const } },
        ]),
      ),
      durableObjects: { RATE_LIMITER: { className: 'RateLimiterDO', useSQLite: true } },
      bindings: all,
      // Every upstream request goes to the fake, whatever host the Worker asked for.
      outboundService: async (request: Request) =>
        fake.fetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: await request.text(),
        }),
    }),
  );
  await mf.ready;
  const request: WorkerHarness['request'] = async (path, init = {}) => {
    const { token, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    return mf.dispatchFetch(`http://worker.test${path}`, {
      ...rest,
      headers,
    } as never) as unknown as Promise<Response>;
  };
  const clients: Client[] = [];
  return {
    mf,
    fake,
    vars: all,
    request,
    async json(path, init) {
      const res = await request(path, init);
      const text = await res.text();
      return { status: res.status, body: (text === '' ? {} : JSON.parse(text)) as never };
    },
    async connect(workspace, token) {
      const transport = new StreamableHTTPClientTransport(new URL(`http://worker.test/mcp/${workspace}`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: (url, init) => mf.dispatchFetch(String(url), init as never) as unknown as Promise<Response>,
      });
      const client = new Client(
        { name: 'test', version: '0.0.0' },
        { versionNegotiation: { mode: 'legacy' } },
      );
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
