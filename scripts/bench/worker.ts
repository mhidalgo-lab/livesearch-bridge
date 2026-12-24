// SPDX-License-Identifier: Apache-2.0
// The real Worker bundle in workerd (Miniflare), for the benchmarks: build, start, and the cold start.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { median } from './compare.ts';

const WORKER_DIR = fileURLToPath(new URL('../../apps/worker', import.meta.url));
export const COLD_RUNS = 5;

/** The Worker as `wrangler deploy` would upload it, in a scratch directory the caller removes. */
export function buildBundle(): { dir: string; script: string; bytes: number; gzipBytes: number } {
  const dir = mkdtempSync(join(tmpdir(), 'lb-bench-'));
  execFileSync(join(WORKER_DIR, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--outdir', dir], {
    cwd: WORKER_DIR,
    stdio: 'pipe',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' },
  });
  const script = join(dir, 'index.js');
  const raw = readFileSync(script);
  return { dir, script, bytes: statSync(script).size, gzipBytes: gzipSync(raw, { level: 9 }).length };
}

/** The part of a Miniflare instance the benchmarks use. */
export interface MiniflareLike {
  ready: Promise<unknown>;
  dispatchFetch(url: string, init?: unknown): Promise<Response>;
  getD1Database(name: string): Promise<unknown>;
  dispose(): Promise<void>;
}

interface MiniflareModule {
  Miniflare: new (options: unknown) => MiniflareLike;
  convertV4MiniflareOptions(options: unknown): unknown;
}

/** A workerd instance running the bundle, with the bindings of wrangler.jsonc and `options` on top. */
export async function startWorker(
  bundle: { dir: string; script: string },
  options: { readonly bindings: Record<string, string> } & Record<string, unknown>,
): Promise<MiniflareLike> {
  const requireFromWorker = createRequire(pathToFileURL(join(WORKER_DIR, 'package.json')));
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(requireFromWorker.resolve('miniflare')).href
  )) as MiniflareModule;
  return new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: bundle.script,
      modulesRoot: bundle.dir,
      compatibilityDate: '2026-12-01',
      d1Databases: { DB: 'bench-db' },
      // The Worker does not boot without its Rate Limiting namespaces. A benchmark is not a rate limit test.
      ratelimits: Object.fromEntries(
        ['RATE_LIMIT_TOKEN', 'RATE_LIMIT_USER', 'RATE_LIMIT_CREDENTIAL', 'AUTH_FAILURES'].map((name, i) => [
          name,
          { namespace_id: String(1001 + i), simple: { limit: 100_000, period: 60 } },
        ]),
      ),
      durableObjects: { RATE_LIMITER: { className: 'RateLimiterDO', useSQLite: true } },
      ...options,
    }),
  );
}

export async function measureColdStart(bundle: { dir: string; script: string }): Promise<{
  freshDatabase: number;
  migratedDatabase: number;
  warmRequest: number;
}> {
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
  const fresh: number[] = [];
  const migrated: number[] = [];
  const warm: number[] = [];
  const timeFirst = async (persist: string): Promise<{ first: number; second: number }> => {
    const mf = await startWorker(bundle, {
      d1Persist: persist,
      // The Worker logs a line per request at `info`; the benchmark prints its own report.
      bindings: { LB_MASTER_KEY: key, LB_PLAN: 'free', LB_LOG_LEVEL: 'error' },
    });
    try {
      await mf.ready;
      const a = performance.now();
      const first = await mf.dispatchFetch('http://worker.test/readyz');
      const firstMs = performance.now() - a;
      await first.text();
      if (first.status !== 200) throw new Error(`the Worker did not boot in Miniflare: ${first.status}`);
      const b = performance.now();
      await (await mf.dispatchFetch('http://worker.test/healthz')).text();
      return { first: firstMs, second: performance.now() - b };
    } finally {
      await mf.dispose();
    }
  };
  for (let i = 0; i < COLD_RUNS; i++) {
    const persist = mkdtempSync(join(tmpdir(), 'lb-bench-d1-'));
    try {
      const a = await timeFirst(persist);
      fresh.push(a.first);
      // Same database, new instance: a new isolate in service, nothing left to migrate.
      const b = await timeFirst(persist);
      migrated.push(b.first);
      warm.push(b.second);
    } finally {
      rmSync(persist, { recursive: true, force: true });
    }
  }
  return { freshDatabase: median(fresh), migratedDatabase: median(migrated), warmRequest: median(warm) };
}
