// SPDX-License-Identifier: Apache-2.0
// The regression rule of `pnpm bench:cpu` (P4-09), kept apart from the measuring so it can be tested with plain
// numbers. CI runners differ in speed and are noisy, so:
//   - every figure is a median of several runs;
//   - CPU and cold-start figures are scaled by a calibration workload measured in the same run, so a slow runner does
//     not look like a regression;
//   - the margins are generous (relative and absolute), so only a change that clearly costs more fails.

/** Free plan CPU limit per invocation, in milliseconds (ADR-0016). */
export const FREE_CPU_LIMIT_MS = 10;

export interface Bench {
  /** CPU milliseconds of the calibration workload on the machine that measured the rest. */
  readonly calibrationMs: number;
  /** Median CPU milliseconds of one HTTP request per case (a tool call, or `tools/list`). */
  readonly cpuMs: Readonly<Record<string, number>>;
  /** Built Worker bundle, bytes. */
  readonly bundle: { readonly bytes: number; readonly gzipBytes: number };
  /** Median wall-clock milliseconds of the first request to a fresh workerd instance. */
  readonly coldStartMs: { readonly freshDatabase: number; readonly migratedDatabase: number };
}

export const MARGINS = Object.freeze({
  /** A case fails above `baseline * scale * CPU_RELATIVE + CPU_ABSOLUTE_MS`. */
  CPU_RELATIVE: 1.75,
  CPU_ABSOLUTE_MS: 1.5,
  /** Cold start fails above `baseline * scale * COLD_RELATIVE + COLD_ABSOLUTE_MS`. */
  COLD_RELATIVE: 2,
  COLD_ABSOLUTE_MS: 400,
  /** The bundle fails above `baseline * BUNDLE_RELATIVE + BUNDLE_ABSOLUTE_BYTES` (compressed size). */
  BUNDLE_RELATIVE: 1.2,
  BUNDLE_ABSOLUTE_BYTES: 20 * 1024,
  /** The calibration ratio is clamped, so a broken calibration cannot hide a regression. */
  SCALE_MIN: 0.5,
  SCALE_MAX: 3,
});

export interface Finding {
  readonly name: string;
  readonly current: number;
  /** What the baseline allows on this machine. */
  readonly limit: number;
  readonly baseline: number | undefined;
  readonly ok: boolean;
}

export function scaleOf(current: Bench, baseline: Bench): number {
  const raw = baseline.calibrationMs > 0 ? current.calibrationMs / baseline.calibrationMs : 1;
  return Math.min(MARGINS.SCALE_MAX, Math.max(MARGINS.SCALE_MIN, raw));
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Every figure of `current` against the baseline. A case missing from the baseline is reported, never failed. */
export function compare(current: Bench, baseline: Bench): Finding[] {
  const scale = scaleOf(current, baseline);
  const out: Finding[] = [];
  for (const [name, ms] of Object.entries(current.cpuMs)) {
    const base = baseline.cpuMs[name];
    const limit =
      base === undefined
        ? Number.POSITIVE_INFINITY
        : base * scale * MARGINS.CPU_RELATIVE + MARGINS.CPU_ABSOLUTE_MS;
    out.push({ name: `cpu ${name}`, current: ms, limit, baseline: base, ok: ms <= limit });
  }
  const gz = baseline.bundle.gzipBytes * MARGINS.BUNDLE_RELATIVE + MARGINS.BUNDLE_ABSOLUTE_BYTES;
  out.push({
    name: 'bundle gzip bytes',
    current: current.bundle.gzipBytes,
    limit: gz,
    baseline: baseline.bundle.gzipBytes,
    ok: current.bundle.gzipBytes <= gz,
  });
  for (const key of ['freshDatabase', 'migratedDatabase'] as const) {
    const base = baseline.coldStartMs[key];
    const limit = base * scale * MARGINS.COLD_RELATIVE + MARGINS.COLD_ABSOLUTE_MS;
    out.push({
      name: `cold start ${key}`,
      current: current.coldStartMs[key],
      limit,
      baseline: base,
      ok: current.coldStartMs[key] <= limit,
    });
  }
  return out;
}
