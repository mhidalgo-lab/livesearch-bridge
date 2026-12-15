// SPDX-License-Identifier: Apache-2.0
// The regression rule of the CPU benchmark (P4-09): noise passes, a clear regression fails, and a slower machine does
// not look like one.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type Bench, compare, confirmCpu, MARGINS, median, scaleOf } from '../bench/compare.ts';

const baseline: Bench = {
  calibrationMs: 8,
  cpuMs: { search_products: 2.5, check_search_queries: 7 },
  bundle: { bytes: 1_800_000, gzipBytes: 360_000 },
  coldStartMs: { freshDatabase: 60, migratedDatabase: 60 },
};

const withCpu = (over: Record<string, number>, extra: Partial<Bench> = {}): Bench => ({
  ...baseline,
  ...extra,
  cpuMs: { ...baseline.cpuMs, ...over },
});

const failed = (current: Bench): string[] =>
  compare(current, baseline)
    .filter((f) => !f.ok)
    .map((f) => f.name);

describe('compare', () => {
  it('passes the baseline itself and ordinary noise', () => {
    expect(failed(baseline)).toEqual([]);
    expect(failed(withCpu({ search_products: 4.2, check_search_queries: 11 }))).toEqual([]);
    expect(failed({ ...baseline, coldStartMs: { freshDatabase: 200, migratedDatabase: 300 } })).toEqual([]);
  });

  it('fails a tool that costs clearly more', () => {
    expect(
      failed(withCpu({ search_products: 2.5 * MARGINS.CPU_RELATIVE + MARGINS.CPU_ABSOLUTE_MS + 0.5 })),
    ).toEqual(['cpu search_products']);
  });

  it('re-measures a failing CPU case and fails it only when it fails every time', async () => {
    const noisy = withCpu({ search_products: 2.5 * MARGINS.CPU_RELATIVE + MARGINS.CPU_ABSOLUTE_MS + 0.5 });
    const calls: string[][] = [];
    const fine = await confirmCpu(noisy, baseline, async (names) => {
      calls.push([...names]);
      return { search_products: 3 };
    });
    expect(fine.filter((f) => !f.ok)).toEqual([]);
    expect(calls).toEqual([['search_products']]);
    let n = 0;
    const stillBad = await confirmCpu(noisy, baseline, async () => {
      n++;
      return { search_products: 50 };
    });
    expect(n).toBe(MARGINS.CPU_REMEASURE);
    expect(stillBad.filter((f) => !f.ok).map((f) => f.name)).toEqual(['cpu search_products']);
  });

  it('keeps the bundle and cold start as single-shot gates', async () => {
    let measured = false;
    const findings = await confirmCpu(
      { ...baseline, bundle: { bytes: 2_500_000, gzipBytes: 520_000 } },
      baseline,
      async () => {
        measured = true;
        return {};
      },
    );
    expect(findings.filter((f) => !f.ok).map((f) => f.name)).toEqual(['bundle gzip bytes']);
    expect(measured).toBe(false);
  });

  it('scales by the calibration: a machine twice as slow is not a regression, a regression on it still is', () => {
    const slow = { calibrationMs: 16 };
    expect(scaleOf({ ...baseline, ...slow }, baseline)).toBe(2);
    expect(failed(withCpu({ search_products: 5.5 }, slow))).toEqual([]);
    expect(failed(withCpu({ search_products: 14 }, slow))).toEqual(['cpu search_products']);
  });

  it('clamps the scale so a broken calibration cannot hide a regression', () => {
    expect(scaleOf({ ...baseline, calibrationMs: 800 }, baseline)).toBe(MARGINS.SCALE_MAX);
    expect(scaleOf({ ...baseline, calibrationMs: 0.01 }, baseline)).toBe(MARGINS.SCALE_MIN);
  });

  it('fails a bundle that grew a lot, a cold start that quadrupled and slowed by seconds', () => {
    expect(failed({ ...baseline, bundle: { bytes: 2_500_000, gzipBytes: 520_000 } })).toEqual([
      'bundle gzip bytes',
    ]);
    expect(failed({ ...baseline, coldStartMs: { freshDatabase: 900, migratedDatabase: 60 } })).toEqual([
      'cold start freshDatabase',
    ]);
  });

  it('reports a case missing from the baseline without failing it', () => {
    const findings = compare(withCpu({ new_tool: 50 }), baseline);
    const added = findings.find((f) => f.name === 'cpu new_tool');
    expect(added?.baseline).toBeUndefined();
    expect(added?.ok).toBe(true);
  });

  it('takes medians', () => {
    expect(median([5, 1, 100])).toBe(5);
    expect(median([1, 2, 3, 100])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe('the committed baseline', () => {
  it('is well formed and covers every tool', () => {
    const file = JSON.parse(
      readFileSync(new URL('../bench/baseline.json', import.meta.url), 'utf8'),
    ) as Bench;
    expect(file.calibrationMs).toBeGreaterThan(0);
    expect(file.bundle.gzipBytes).toBeGreaterThan(0);
    const tools = Object.keys(file.cpuMs).map((n) => n.split(' ')[0]);
    for (const name of [
      'whoami',
      'search_products',
      'get_search_suggestions',
      'get_facets',
      'list_search_attributes',
      'list_categories',
      'get_product',
      'get_product_variants',
      'compare_search_scopes',
      'check_search_queries',
      'scan_listing_quality',
      'diagnose_facet',
      'diagnose_product_visibility',
    ]) {
      expect(tools, name).toContain(name);
    }
  });
});
