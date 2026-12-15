// SPDX-License-Identifier: Apache-2.0
// pnpm bench:cpu [--update] [--runs N]: CPU per tool call and cold start of the Worker bundle (P4-09, ADR-0016).
//
// What is measured, and where:
//   - CPU per tool call: Node `process.cpuUsage()` around one in-process HTTP request through the whole app (bearer
//     authentication, access, MCP handler, the tool, the audit write) against the fake Live Search and in-memory SQLite.
//     It is V8 on Node, not workerd, and it includes the fake's own work, so it is a regression meter and a rough guide
//     against the Free plan's 10 ms, not a prediction. Medians of several rounds, after a warm-up.
//   - Cold start: wall-clock time of the first request to a fresh workerd instance (Miniflare) running the real bundle,
//     on an empty D1 database (the first deploy, which migrates) and on a migrated one (a new isolate in service).
//   - Bundle size: the built Worker script, raw and gzip.
// A baseline lives in scripts/bench/baseline.json; the margins are in scripts/bench/compare.ts. Run with
// `node --conditions=source` (the package script does) so the workspace packages resolve to their sources.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { type Bench, confirmCpu, FREE_CPU_LIMIT_MS, median, scaleOf } from './bench/compare.ts';
import { makeWorld } from './bench/world.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORKER_DIR = join(ROOT, 'apps/worker');
const BASELINE = new URL('./bench/baseline.json', import.meta.url);

const args = process.argv.slice(2);
const update = args.includes('--update');
const runsFlag = args.indexOf('--runs');
const ROUNDS = runsFlag >= 0 ? Math.max(3, Number(args[runsFlag + 1])) : 9;
const CALLS_PER_ROUND = 12;
const WARMUP_CALLS = 40;
const COLD_RUNS = 5;

interface Case {
  readonly name: string;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
  /** A JSON-RPC method other than tools/call. */
  readonly method?: string;
}

const phrases = ['tent', 'sleeping bag', 'rain jacket', 'stove', 'mug', 'lamp', 'zzz nothing', 'tent 4p'];
const CASES: readonly Case[] = [
  { name: 'tools/list', method: 'tools/list' },
  { name: 'whoami', tool: 'whoami', args: {} },
  { name: 'search_products', tool: 'search_products', args: { phrase: 'tent' } },
  { name: 'get_search_suggestions', tool: 'get_search_suggestions', args: { phrase: 'te' } },
  { name: 'get_facets', tool: 'get_facets', args: { phrase: 'tent' } },
  { name: 'list_search_attributes', tool: 'list_search_attributes', args: {} },
  { name: 'list_categories', tool: 'list_categories', args: {} },
  { name: 'get_product', tool: 'get_product', args: { sku: 'TENT-2P' } },
  { name: 'get_product_variants', tool: 'get_product_variants', args: { sku: 'JKT-RAIN' } },
  {
    name: 'compare_search_scopes',
    tool: 'compare_search_scopes',
    args: { phrase: 'tent', customer_groups: ['0', '2'] },
  },
  {
    name: 'check_search_queries (8 phrases)',
    tool: 'check_search_queries',
    args: { queries: phrases.map((phrase) => ({ phrase })) },
  },
  {
    name: 'check_search_queries (20 phrases)',
    tool: 'check_search_queries',
    args: { queries: Array.from({ length: 20 }, (_, i) => ({ phrase: phrases[i % phrases.length] })) },
  },
  { name: 'scan_listing_quality', tool: 'scan_listing_quality', args: { phrase: 'tent' } },
  { name: 'diagnose_facet', tool: 'diagnose_facet', args: { attribute: 'color', phrase: 'tent' } },
  {
    name: 'diagnose_product_visibility',
    tool: 'diagnose_product_visibility',
    args: { sku: 'TENT-2P', phrase: 'tent' },
  },
];

const cpuMs = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/** A fixed workload (hashing and JSON) whose cost follows the machine's speed; the yardstick of the run. */
async function calibrate(): Promise<number> {
  const work = (): void => {
    let h = 'seed';
    for (let i = 0; i < 400; i++) {
      h = createHash('sha256').update(h).digest('hex');
      JSON.parse(JSON.stringify({ h, list: Array.from({ length: 40 }, (_, k) => ({ k, h })) }));
    }
  };
  for (let i = 0; i < 5; i++) work();
  const rounds: number[] = [];
  for (let r = 0; r < 9; r++) {
    const start = cpuMs();
    for (let i = 0; i < 10; i++) work();
    rounds.push((cpuMs() - start) / 10);
  }
  return median(rounds);
}

async function measureCpu(
  cases: readonly Case[] = CASES,
): Promise<{ cpu: Record<string, number>; upstream: Record<string, number> }> {
  const h = await makeWorld();
  try {
    let id = 0;
    const once = async (c: Case): Promise<void> => {
      const body = {
        jsonrpc: '2.0',
        id: ++id,
        method: c.method ?? 'tools/call',
        ...(c.tool === undefined ? {} : { params: { name: c.tool, arguments: c.args ?? {} } }),
      };
      const { status, text } = await h.post(body);
      if (status !== 200 || /"isError":\s*true/.test(text)) {
        throw new Error(`bench case "${c.name}" did not succeed: ${status} ${text.slice(0, 300)}`);
      }
    };
    const cpu: Record<string, number> = {};
    const upstream: Record<string, number> = {};
    for (const c of cases) {
      for (let i = 0; i < WARMUP_CALLS; i++) await once(c);
      const fakeBefore = h.fake.requests.length;
      const rounds: number[] = [];
      for (let r = 0; r < ROUNDS; r++) {
        const start = cpuMs();
        for (let i = 0; i < CALLS_PER_ROUND; i++) await once(c);
        rounds.push((cpuMs() - start) / CALLS_PER_ROUND);
      }
      cpu[c.name] = median(rounds);
      upstream[c.name] = Math.round((h.fake.requests.length - fakeBefore) / (ROUNDS * CALLS_PER_ROUND));
    }
    return { cpu, upstream };
  } finally {
    await h.close();
  }
}

function buildBundle(): { dir: string; script: string; bytes: number; gzipBytes: number } {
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

interface MiniflareModule {
  Miniflare: new (
    options: unknown,
  ) => {
    ready: Promise<unknown>;
    dispatchFetch(url: string, init?: unknown): Promise<Response>;
    dispose(): Promise<void>;
  };
  convertV4MiniflareOptions(options: unknown): unknown;
}

async function measureColdStart(bundle: { dir: string; script: string }): Promise<{
  freshDatabase: number;
  migratedDatabase: number;
  warmRequest: number;
}> {
  const requireFromWorker = createRequire(pathToFileURL(join(WORKER_DIR, 'package.json')));
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(requireFromWorker.resolve('miniflare')).href
  )) as MiniflareModule;
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
  const fresh: number[] = [];
  const migrated: number[] = [];
  const warm: number[] = [];
  const timeFirst = async (persist: string): Promise<{ first: number; second: number }> => {
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        scriptPath: bundle.script,
        modulesRoot: bundle.dir,
        compatibilityDate: '2026-12-01',
        d1Databases: { DB: 'bench-db' },
        d1Persist: persist,
        // The bindings of wrangler.jsonc: the Worker does not boot without its Rate Limiting namespaces.
        ratelimits: Object.fromEntries(
          ['RATE_LIMIT_TOKEN', 'RATE_LIMIT_USER', 'RATE_LIMIT_CREDENTIAL', 'AUTH_FAILURES'].map((name, i) => [
            name,
            { namespace_id: String(1001 + i), simple: { limit: 100_000, period: 60 } },
          ]),
        ),
        durableObjects: { RATE_LIMITER: { className: 'RateLimiterDO', useSQLite: true } },
        // The Worker logs a line per request at `info`; the benchmark prints its own report.
        bindings: { LB_MASTER_KEY: key, LB_PLAN: 'free', LB_LOG_LEVEL: 'error' },
      }),
    );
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

const fmt = (n: number, digits = 2): string => n.toFixed(digits);

async function main(): Promise<void> {
  const calibrationMs = await calibrate();
  const { cpu, upstream } = await measureCpu();
  const bundle = buildBundle();
  let cold: Awaited<ReturnType<typeof measureColdStart>>;
  try {
    cold = await measureColdStart(bundle);
  } finally {
    rmSync(bundle.dir, { recursive: true, force: true });
  }
  const current: Bench = {
    calibrationMs: Number(fmt(calibrationMs, 3)),
    cpuMs: Object.fromEntries(Object.entries(cpu).map(([k, v]) => [k, Number(fmt(v, 3))])),
    bundle: { bytes: bundle.bytes, gzipBytes: bundle.gzipBytes },
    coldStartMs: {
      freshDatabase: Number(fmt(cold.freshDatabase, 0)),
      migratedDatabase: Number(fmt(cold.migratedDatabase, 0)),
    },
  };

  console.log(
    `CPU per HTTP request (median of ${ROUNDS} rounds of ${CALLS_PER_ROUND}; Node, in-process, against the fake)`,
  );
  console.log(
    `Free plan limit: ${FREE_CPU_LIMIT_MS} ms per invocation. Calibration: ${fmt(calibrationMs, 3)} ms.\n`,
  );
  const width = Math.max(...CASES.map((c) => c.name.length));
  for (const c of CASES) {
    const ms = cpu[c.name] as number;
    const share = Math.round((ms / FREE_CPU_LIMIT_MS) * 100);
    console.log(
      `  ${c.name.padEnd(width)}  ${fmt(ms).padStart(7)} ms  ${String(share).padStart(4)}% of Free  ${String(upstream[c.name]).padStart(2)} upstream`,
    );
  }
  console.log(
    `\nBundle: ${(bundle.bytes / 1024).toFixed(0)} KiB, ${(bundle.gzipBytes / 1024).toFixed(0)} KiB gzip (Free allows 3 MiB compressed).`,
  );
  console.log(
    `Cold start in workerd (first request, wall clock, median of ${COLD_RUNS}): ${fmt(cold.freshDatabase, 0)} ms on an empty database, ${fmt(cold.migratedDatabase, 0)} ms on a migrated one; a warm request takes ${fmt(cold.warmRequest, 0)} ms.`,
  );
  const over = CASES.filter((c) => (cpu[c.name] as number) > FREE_CPU_LIMIT_MS).map((c) => c.name);
  if (over.length > 0) {
    console.log(
      `\nNote: ${over.join(', ')} exceed${over.length === 1 ? 's' : ''} ${FREE_CPU_LIMIT_MS} ms here. The Node figure includes the fake Live Search and is not workerd CPU; check on a staging Worker before relying on it (P4-10).`,
    );
  }

  if (update) {
    writeFileSync(BASELINE, `${JSON.stringify(current, null, 2)}\n`);
    console.log('\nWrote scripts/bench/baseline.json');
    return;
  }
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Bench;
  const findings = await confirmCpu(current, baseline, async (names) => {
    console.log(`\nRe-measuring ${names.join(', ')} (over the limit once; fails only if it does again)...`);
    return (await measureCpu(CASES.filter((c) => names.includes(c.name)))).cpu;
  });
  const bad = findings.filter((f) => !f.ok);
  console.log(`\nAgainst the baseline (machine scale ${fmt(scaleOf(current, baseline))}):`);
  for (const f of findings) {
    const base = f.baseline === undefined ? 'new' : fmt(f.baseline);
    console.log(
      `  ${f.ok ? 'ok  ' : 'FAIL'} ${f.name.padEnd(width + 4)} now ${fmt(f.current).padStart(10)}  baseline ${base.padStart(10)}  limit ${Number.isFinite(f.limit) ? fmt(f.limit).padStart(10) : '       n/a'}`,
    );
  }
  if (bad.length > 0) {
    console.error(
      `\n${bad.length} figure(s) regressed beyond the margins. If the change is intended, run: pnpm bench:cpu --update`,
    );
    process.exitCode = 1;
  }
}

await main();
