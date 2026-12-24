// SPDX-License-Identifier: Apache-2.0
// pnpm bench:hosts: the published performance numbers (docs/guide/benchmarks.md), measured on the built CLI over
// stdio, the built `serve` over HTTP on loopback, and the real Worker bundle in local workerd, all against the fake
// Live Search. Builds first, then writes scripts/bench/hosts.json and the generated part of the page.
//   --quick   few samples, no build, writes nothing: a check that the script works
//   --render  measures nothing; renders the page from the committed figures (a tool's declared cost changed)
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { cpus, loadavg, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { KeyRing } from '../packages/auth/src/index.ts';
import { CORE_TOOLS } from '../packages/core/src/index.ts';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FakeLiveSearch } from '../packages/core/test/harness/index.ts';
import { createSqlStorage } from '../packages/storage/src/index.ts';
import { createD1Driver } from '../packages/storage-d1/src/index.ts';
import { openSqlite } from '../packages/storage-sqlite/src/index.ts';
import { CASES, type Case, requestOf } from './bench/cases.ts';
import { type HostsBench, type Latency, latency, render, updatePage } from './bench/hosts-report.ts';
import { buildBundle, measureColdStart, startWorker } from './bench/worker.ts';
import { seedWorld } from './bench/world.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BIN = fileURLToPath(new URL('../apps/cli/dist/index.mjs', import.meta.url));
const RESULTS = new URL('./bench/hosts.json', import.meta.url);
const PAGE = new URL('../docs/guide/benchmarks.md', import.meta.url);
const quick = process.argv.includes('--quick');
const renderOnly = process.argv.includes('--render');
const SAMPLES = quick ? 5 : 100;
const WARMUP = quick ? 2 : 30;
const STARTS = quick ? 2 : 20;
const LOAD_SECONDS = quick ? 0.5 : 8;
const CLIENTS = [1, 4, 16];

type Call = (body: Record<string, unknown>) => Promise<{ result?: unknown; error?: unknown }>;

/** Resident memory of a process from /proc, or null where there is none (macOS, Windows). */
function rss(child: ChildProcess, field: 'VmRSS' | 'VmHWM'): number | null {
  try {
    const kb = new RegExp(`${field}:\\s+(\\d+) kB`).exec(
      readFileSync(`/proc/${child.pid}/status`, 'utf8'),
    )?.[1];
    return kb === undefined ? null : Math.round(Number(kb) / 1024);
  } catch {
    return null;
  }
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await gone;
}

let nextId = 0;
async function timed(call: Call, c: Case): Promise<{ ms: number; bytes: number }> {
  const body = requestOf(c, ++nextId);
  const start = performance.now();
  const answer = await call(body);
  const ms = performance.now() - start;
  const result = answer.result as { isError?: boolean } | undefined;
  if (result === undefined || result.isError === true) {
    throw new Error(`"${c.name}" did not succeed: ${JSON.stringify(answer).slice(0, 300)}`);
  }
  return { ms, bytes: Buffer.byteLength(JSON.stringify(result)) };
}

async function perCase(
  call: Call,
): Promise<{ latencyMs: Record<string, Latency>; resultBytes: Record<string, number> }> {
  const latencyMs: Record<string, Latency> = {};
  const resultBytes: Record<string, number> = {};
  for (const c of CASES) {
    for (let i = 0; i < WARMUP; i++) await timed(call, c);
    const samples: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const { ms, bytes } = await timed(call, c);
      samples.push(ms);
      resultBytes[c.name] = bytes;
    }
    latencyMs[c.name] = latency(samples);
  }
  return { latencyMs, resultBytes };
}

async function startFake(): Promise<{ endpoint: string; close(): Promise<void> }> {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('./bench/fake-upstream.ts', import.meta.url))],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const endpoint = await new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout }).once('line', resolve);
    child.once('exit', () => reject(new Error('the fake upstream did not start')));
  });
  return { endpoint, close: () => stop(child) };
}

/** The CLI on stdio, spoken to with plain JSON-RPC lines: no client library in the figures. */
async function openStdio(endpoint: string, cache: boolean) {
  const start = performance.now();
  const child = spawn(process.execPath, [BIN], {
    env: {
      PATH: process.env['PATH'] ?? '',
      LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID,
      LB_API_KEY: FAKE_API_KEY,
      LB_TEST_ENDPOINT: endpoint,
      LB_CACHE: cache ? 'on' : 'off',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const waiting = new Map<number, { resolve(v: object): void; reject(e: Error): void }>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as { id?: number };
    if (message.id === undefined) return;
    waiting.get(message.id)?.resolve(message);
    waiting.delete(message.id);
  });
  child.once('exit', () => {
    for (const w of waiting.values()) w.reject(new Error('the CLI exited'));
  });
  const call: Call = (body) =>
    new Promise((resolve, reject) => {
      waiting.set(body['id'] as number, { resolve, reject });
      child.stdin.write(`${JSON.stringify(body)}\n`);
    });
  await call({
    jsonrpc: '2.0',
    id: ++nextId,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '0' } },
  });
  const startupMs = performance.now() - start;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return { child, call, startupMs };
}

async function measureStdio(endpoint: string): Promise<HostsBench['stdio']> {
  const starts: number[] = [];
  for (let i = 0; i < STARTS; i++) {
    const s = await openStdio(endpoint, false);
    starts.push(s.startupMs);
    await stop(s.child);
  }
  const plain = await openStdio(endpoint, false);
  const idleRssMiB = rss(plain.child, 'VmRSS');
  const uncached = await perCase(plain.call);
  const peakRssMiB = rss(plain.child, 'VmHWM');
  await stop(plain.child);
  const cached = await openStdio(endpoint, true);
  const cachedMs = (await perCase(cached.call)).latencyMs;
  await stop(cached.child);
  return { startupMs: latency(starts), idleRssMiB, peakRssMiB, cachedMs, ...uncached };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function httpCall(send: (init: RequestInit) => Promise<Response>, token: string): Call {
  return async (body) => {
    const res = await send({
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    const json = text.startsWith('{') ? text : /^data: (.*)$/m.exec(text)?.[1];
    return JSON.parse(json ?? '{}') as { result?: unknown };
  };
}

async function measureServe(endpoint: string): Promise<HostsBench['serve']> {
  const dir = mkdtempSync(join(tmpdir(), 'lb-bench-serve-'));
  const key = crypto.getRandomValues(new Uint8Array(32));
  let child: ChildProcess | undefined;
  try {
    const db = join(dir, 'bench.db');
    const storage = createSqlStorage(openSqlite(db));
    await storage.migrate();
    const token = await seedWorld(storage, await KeyRing.fromKeys([key]));
    await storage.close();
    const port = await freePort();
    const start = performance.now();
    child = spawn(process.execPath, [BIN, 'serve'], {
      env: {
        PATH: process.env['PATH'] ?? '',
        LB_MASTER_KEY: Buffer.from(key).toString('base64'),
        LB_DB_PATH: db,
        LB_SERVE_PORT: String(port),
        LB_TEST_ENDPOINT: endpoint,
        LB_CACHE: 'off',
        LB_LOG_LEVEL: 'error',
        // A benchmark is not a rate limit test: the highest limits the settings allow.
        LB_RATE_LIMIT_PER_MINUTE: '100000',
        LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE: '1000000',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const base = `http://127.0.0.1:${port}`;
    for (;;) {
      if (child.exitCode !== null) throw new Error('serve exited early');
      const ok = await fetch(`${base}/healthz`).then(
        async (r) => (await r.text(), r.ok),
        () => false,
      );
      if (ok) break;
      if (performance.now() - start > 30_000) throw new Error('serve did not start');
      await new Promise((r) => setTimeout(r, 5));
    }
    const startupMs = Math.round(performance.now() - start);
    const idleRssMiB = rss(child, 'VmRSS');
    const call = httpCall((init) => fetch(`${base}/mcp/main`, init), token);
    const { latencyMs } = await perCase(call);
    const search = CASES.find((c) => c.name === 'search_products') as Case;
    const load: HostsBench['serve']['load'][number][] = [];
    for (const clients of CLIENTS) {
      const samples: number[] = [];
      const begin = performance.now();
      const until = begin + LOAD_SECONDS * 1000;
      await Promise.all(
        Array.from({ length: clients }, async () => {
          while (performance.now() < until) samples.push((await timed(call, search)).ms);
        }),
      );
      const seconds = (performance.now() - begin) / 1000;
      load.push({ clients, perSecond: Math.round(samples.length / seconds), latencyMs: latency(samples) });
    }
    return { startupMs, idleRssMiB, peakRssMiB: rss(child, 'VmHWM'), latencyMs, load };
  } finally {
    if (child !== undefined) await stop(child);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function measureWorker(): Promise<HostsBench['worker']> {
  const bundle = buildBundle();
  try {
    const cold = await measureColdStart(bundle);
    const fake = new FakeLiveSearch();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const mf = await startWorker(bundle, {
      bindings: {
        LB_MASTER_KEY: Buffer.from(key).toString('base64'),
        // Paid: Free hides the two tools whose cost is above its call budget ceiling.
        LB_PLAN: 'paid',
        LB_CACHE: 'off',
        LB_LOG_LEVEL: 'error',
      },
      outboundService: async (request: Request) =>
        fake.fetch(request.url, {
          method: request.method,
          headers: new Headers(request.headers),
          body: await request.text(),
        }),
    });
    try {
      await mf.ready;
      const storage = createSqlStorage(createD1Driver((await mf.getD1Database('DB')) as never));
      await storage.migrate();
      const token = await seedWorld(storage, await KeyRing.fromKeys([key]));
      const call = httpCall((init) => mf.dispatchFetch('http://worker.test/mcp/main', init), token);
      const { latencyMs } = await perCase(call);
      const upstream: Record<string, number> = {};
      for (const c of CASES) {
        const before = fake.requests.length;
        await timed(call, c);
        upstream[c.name] = fake.requests.length - before;
      }
      return {
        bundleBytes: bundle.bytes,
        bundleGzipBytes: bundle.gzipBytes,
        coldStartMs: {
          freshDatabase: Math.round(cold.freshDatabase),
          migratedDatabase: Math.round(cold.migratedDatabase),
        },
        latencyMs,
        upstream,
      };
    } finally {
      await mf.dispose();
    }
  } finally {
    rmSync(bundle.dir, { recursive: true, force: true });
  }
}

async function measure(): Promise<HostsBench> {
  // Before the build, which is load of our own.
  const before = loadavg()[0] as number;
  if (!quick) execFileSync('pnpm', ['build'], { stdio: ['ignore', 'ignore', 'inherit'], cwd: ROOT });
  const fake = await startFake();
  let stdio: HostsBench['stdio'];
  let serve: HostsBench['serve'];
  try {
    stdio = await measureStdio(fake.endpoint);
    serve = await measureServe(fake.endpoint);
  } finally {
    await fake.close();
  }
  const worker = await measureWorker();
  const { version } = JSON.parse(
    readFileSync(new URL('../apps/cli/package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  return {
    environment: {
      date: new Date().toISOString().slice(0, 10),
      version,
      node: process.versions.node,
      cpu: cpus()[0]?.model.trim() ?? 'unknown CPU',
      cores: cpus().length,
      memoryGiB: Math.round(totalmem() / 1024 ** 3),
      system: `${process.platform} ${process.arch}${/microsoft/i.test(release()) ? ' (WSL2)' : ''}`,
      load: { before, after: loadavg()[0] as number },
    },
    samples: SAMPLES,
    stdio,
    serve,
    worker,
  };
}

const bench = renderOnly ? (JSON.parse(readFileSync(RESULTS, 'utf8')) as HostsBench) : await measure();
const generated = render(bench, CORE_TOOLS);
console.log(generated);
if (!quick) {
  writeFileSync(RESULTS, `${JSON.stringify(bench, null, 2)}\n`);
  writeFileSync(PAGE, updatePage(readFileSync(PAGE, 'utf8'), generated));
  console.log('\nWrote scripts/bench/hosts.json and docs/guide/benchmarks.md');
}
