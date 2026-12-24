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
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { CASES, type Case, requestOf } from './bench/cases.ts';
import { type Bench, confirmCpu, FREE_CPU_LIMIT_MS, median, scaleOf } from './bench/compare.ts';
import { buildBundle, COLD_RUNS, measureColdStart } from './bench/worker.ts';
import { makeWorld } from './bench/world.ts';

const BASELINE = new URL('./bench/baseline.json', import.meta.url);

const args = process.argv.slice(2);
const update = args.includes('--update');
const runsFlag = args.indexOf('--runs');
const ROUNDS = runsFlag >= 0 ? Math.max(3, Number(args[runsFlag + 1])) : 9;
const CALLS_PER_ROUND = 12;
const WARMUP_CALLS = 40;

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
      const { status, text } = await h.post(requestOf(c, ++id));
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
    `\nBundle: ${(bundle.bytes / 1024).toFixed(0)} KiB, ${(bundle.gzipBytes / 1024).toFixed(0)} KiB gzip (the platform allows 64 MiB uncompressed).`,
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
