// SPDX-License-Identifier: Apache-2.0
// The numbers of docs/guide/benchmarks.md: the shape of scripts/bench/hosts.json, the Cloudflare prices, and the
// rendering between the page's markers. Kept apart from the measuring (scripts/bench-hosts.ts) so a test can check
// that the page matches the figures and the tools' declared costs.
import { CASES } from './cases.ts';

export interface Latency {
  readonly p50: number;
  readonly p95: number;
}

export interface HostsBench {
  readonly environment: {
    readonly date: string;
    readonly version: string;
    readonly node: string;
    readonly cpu: string;
    readonly cores: number;
    readonly memoryGiB: number;
    readonly system: string;
    /** One-minute load average before and after the run. */
    readonly load: { readonly before: number; readonly after: number };
  };
  readonly samples: number;
  readonly stdio: {
    readonly startupMs: Latency;
    readonly idleRssMiB: number | null;
    readonly peakRssMiB: number | null;
    readonly latencyMs: Readonly<Record<string, Latency>>;
    readonly cachedMs: Readonly<Record<string, Latency>>;
    readonly resultBytes: Readonly<Record<string, number>>;
  };
  readonly serve: {
    readonly startupMs: number;
    readonly idleRssMiB: number | null;
    readonly peakRssMiB: number | null;
    readonly latencyMs: Readonly<Record<string, Latency>>;
    readonly load: readonly {
      readonly clients: number;
      readonly perSecond: number;
      readonly latencyMs: Latency;
    }[];
  };
  readonly worker: {
    readonly bundleBytes: number;
    readonly bundleGzipBytes: number;
    readonly coldStartMs: { readonly freshDatabase: number; readonly migratedDatabase: number };
    readonly latencyMs: Readonly<Record<string, Latency>>;
    /** Upstream requests one call made, counted by the fake with the response cache off. */
    readonly upstream: Readonly<Record<string, number>>;
  };
}

/** Nearest-rank percentile; `p` from 0 to 100. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new RangeError('no samples');
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] as number;
}

const round = (n: number, digits: number): number => Number(n.toFixed(digits));

export function latency(values: readonly number[]): Latency {
  return { p50: round(percentile(values, 50), 2), p95: round(percentile(values, 95), 2) };
}

/** Cloudflare list prices in USD (Workers Paid, Standard usage) and what the plan includes a month. */
export const CLOUDFLARE_PAID = Object.freeze({
  readOn: '2026-12-24',
  baseUsd: 5,
  requests: { included: 10_000_000, usdPerMillion: 0.3 },
  cpuMs: { included: 30_000_000, usdPerMillion: 0.02 },
  d1RowsWritten: { included: 50_000_000, usdPerMillion: 1 },
});

/** What one tool call uses on the Worker, from the staging run and the D1 estimate of docs/guide/cloudflare.md. */
export const PER_CALL: Readonly<Record<'requests' | 'cpuMs' | 'd1RowsWritten', number>> = Object.freeze({
  requests: 1,
  cpuMs: 9.4,
  d1RowsWritten: 4,
});

/** Estimated monthly bill for `calls` tool calls on Workers Paid: the plan plus usage above what it includes. */
export function monthlyUsd(calls: number, perCall: typeof PER_CALL = PER_CALL): number {
  const over = (price: { included: number; usdPerMillion: number }, used: number): number =>
    (Math.max(0, used - price.included) / 1_000_000) * price.usdPerMillion;
  return (
    CLOUDFLARE_PAID.baseUsd +
    over(CLOUDFLARE_PAID.requests, calls * perCall.requests) +
    over(CLOUDFLARE_PAID.cpuMs, calls * perCall.cpuMs) +
    over(CLOUDFLARE_PAID.d1RowsWritten, calls * perCall.d1RowsWritten)
  );
}

export const BEGIN = '<!-- BEGIN GENERATED: pnpm bench:hosts -->';
export const END = '<!-- END GENERATED -->';

const ms = (n: number | undefined): string =>
  n === undefined ? 'n/a' : n < 10 ? n.toFixed(1) : n.toFixed(0);
const pair = (l: Latency | undefined): string => `${ms(l?.p50)} / ${ms(l?.p95)}`;
const kib = (bytes: number | undefined): string =>
  bytes === undefined ? 'n/a' : `${(bytes / 1024).toFixed(1)} KiB`;
const mib = (n: number | null): string => (n === null ? 'n/a' : `${n.toFixed(0)} MiB`);
const label = (name: string): string => name.replace(/^[a-z_/]+/, (tool) => `\`${tool}\``);

export interface ToolCost {
  readonly name: string;
  readonly group: string;
  readonly cost: number;
}

export function render(b: HostsBench, tools: readonly ToolCost[]): string {
  const e = b.environment;
  const observed = (tool: string): string => {
    const counts = CASES.filter((c) => c.tool === tool).map((c) => b.worker.upstream[c.name]);
    return counts.length === 0 ? 'not measured' : String(Math.max(...counts.map((n) => n ?? 0)));
  };
  return [
    `Measured on ${e.date} with version ${e.version}, Node ${e.node}, ${e.system}, ${e.cpu}, ${e.cores} cores and`,
    `${e.memoryGiB} GiB of memory available to the system. One-minute load average: ${e.load.before.toFixed(2)} before the run,`,
    `${e.load.after.toFixed(2)} after it (the run itself adds load). ${b.samples} samples per figure after a warm-up.`,
    ...(e.load.before > e.cores / 4
      ? ['', '**The machine was not idle when the run started, so read these figures as upper bounds.**']
      : []),
    '',
    '### Latency per call',
    '',
    'Milliseconds, p50 / p95, one call at a time, response cache off unless the column says so.',
    '',
    '| Call | stdio | stdio, cached | `serve` | Worker, local workerd | Result size |',
    '|---|---|---|---|---|---|',
    ...CASES.map(
      (c) =>
        `| ${label(c.name)} | ${pair(b.stdio.latencyMs[c.name])} | ${pair(b.stdio.cachedMs[c.name])} | ${pair(b.serve.latencyMs[c.name])} | ${pair(b.worker.latencyMs[c.name])} | ${kib(b.stdio.resultBytes[c.name])} |`,
    ),
    '',
    '### Startup, memory and size',
    '',
    '| | stdio | `serve` | Worker, local workerd |',
    '|---|---|---|---|',
    `| Start to first answer | ${ms(b.stdio.startupMs.p50)} ms (p95 ${ms(b.stdio.startupMs.p95)}), process start to \`initialize\` | ${ms(b.serve.startupMs)} ms, process start to \`/healthz\` | ${ms(b.worker.coldStartMs.migratedDatabase)} ms, first request of an instance; ${ms(b.worker.coldStartMs.freshDatabase)} ms when it also creates the database |`,
    `| Memory after start (RSS) | ${mib(b.stdio.idleRssMiB)} | ${mib(b.serve.idleRssMiB)} | not measured |`,
    `| Peak memory of the run (RSS) | ${mib(b.stdio.peakRssMiB)} | ${mib(b.serve.peakRssMiB)} | not measured |`,
    `| Script size | | | ${(b.worker.bundleBytes / 1024).toFixed(0)} KiB (${(b.worker.bundleGzipBytes / 1024).toFixed(0)} KiB gzip) |`,
    '',
    '### `serve` under load',
    '',
    '`search_products` from one user, each client sending its next call as soon as the last one is answered.',
    '',
    '| Concurrent clients | Calls per second | Latency p50 / p95, ms |',
    '|---|---|---|',
    ...b.serve.load.map((l) => `| ${l.clients} | ${l.perSecond.toFixed(0)} | ${pair(l.latencyMs)} |`),
    '',
    '### Upstream requests per call',
    '',
    '"Declared" is the most one call can make (ADR-0009). "Measured" is what the benchmark call made, with the cache off;',
    'the benchmark covers the default tools, not the opt-in groups or the monitors.',
    '',
    '| Tool | Group | Declared | Measured |',
    '|---|---|---|---|',
    ...tools.map((t) => `| \`${t.name}\` | ${t.group} | ${t.cost} | ${observed(t.name)} |`),
    '',
    '### What a month on Workers Paid costs',
    '',
    `List prices read on ${CLOUDFLARE_PAID.readOn}: $${CLOUDFLARE_PAID.baseUsd} a month, then $${CLOUDFLARE_PAID.requests.usdPerMillion.toFixed(2)} per million requests above 10 million,`,
    `$${CLOUDFLARE_PAID.cpuMs.usdPerMillion.toFixed(2)} per million CPU milliseconds above 30 million and $${CLOUDFLARE_PAID.d1RowsWritten.usdPerMillion.toFixed(2)} per million D1 rows written above 50`,
    `million. Assumed per tool call: ${PER_CALL.requests} request, ${PER_CALL.cpuMs} ms of CPU and ${PER_CALL.d1RowsWritten} rows written.`,
    '',
    '| Tool calls a month | Estimate |',
    '|---|---|',
    ...[100_000, 1_000_000, 10_000_000].map(
      (n) => `| ${n.toLocaleString('en-US').replaceAll(',', ' ')} | $${monthlyUsd(n).toFixed(2)} |`,
    ),
  ].join('\n');
}

/** `page` with the generated part replaced. */
export function updatePage(page: string, generated: string): string {
  const from = page.indexOf(BEGIN);
  const to = page.indexOf(END);
  if (from === -1 || to < from) throw new Error('the page has no generated markers');
  return `${page.slice(0, from + BEGIN.length)}\n\n${generated}\n\n${page.slice(to)}`;
}
