// SPDX-License-Identifier: Apache-2.0
// The published benchmark page (P10-03): the arithmetic, and that the page matches the committed figures and the
// declared cost of every tool.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CORE_TOOLS } from '../../packages/core/src/index.ts';
import { CASES, requestOf } from '../bench/cases.ts';
import {
  BEGIN,
  END,
  type HostsBench,
  latency,
  monthlyUsd,
  percentile,
  render,
  updatePage,
} from '../bench/hosts-report.ts';

const bench = JSON.parse(readFileSync(new URL('../bench/hosts.json', import.meta.url), 'utf8')) as HostsBench;

describe('percentile', () => {
  it('is nearest-rank, whatever the order of the samples', () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 0)).toBe(1);
    expect(percentile(values, 100)).toBe(100);
    expect(percentile([7], 95)).toBe(7);
    expect(latency([1.234, 5.678])).toEqual({ p50: 1.23, p95: 5.68 });
  });

  it('refuses an empty sample instead of reporting zero', () => {
    expect(() => percentile([], 50)).toThrow(RangeError);
  });
});

describe('monthlyUsd', () => {
  it('charges only what is above the included usage', () => {
    expect(monthlyUsd(0)).toBe(5);
    expect(monthlyUsd(1_000_000)).toBe(5);
    // 20 M requests (10 over), 200 M CPU ms (170 over), 80 M rows (30 over).
    expect(monthlyUsd(20_000_000, { requests: 1, cpuMs: 10, d1RowsWritten: 4 })).toBeCloseTo(
      5 + 3 + 3.4 + 30,
      6,
    );
  });
});

describe('updatePage', () => {
  it('replaces only the generated part, and is stable', () => {
    const page = `a\n${BEGIN}\nold\n${END}\nb\n`;
    const once = updatePage(page, 'new');
    expect(once).toBe(`a\n${BEGIN}\n\nnew\n\n${END}\nb\n`);
    expect(updatePage(once, 'new')).toBe(once);
    expect(() => updatePage('no markers', 'new')).toThrow(/markers/);
  });
});

describe('the published page', () => {
  it('matches the committed figures and the declared costs', () => {
    const page = readFileSync(new URL('../../docs/guide/benchmarks.md', import.meta.url), 'utf8');
    // Stale? node --conditions=source scripts/bench-hosts.ts --render
    expect(updatePage(page, render(bench, CORE_TOOLS))).toBe(page);
  });

  it('has a figure for every case on every host', () => {
    for (const c of CASES) {
      for (const figures of [
        bench.stdio.latencyMs,
        bench.stdio.cachedMs,
        bench.serve.latencyMs,
        bench.worker.latencyMs,
      ]) {
        expect(figures[c.name]?.p50, c.name).toBeGreaterThan(0);
      }
    }
  });

  it('never measured more upstream requests than a tool declares', () => {
    for (const c of CASES.filter((x) => x.tool !== undefined)) {
      const tool = CORE_TOOLS.find((t) => t.name === c.tool);
      expect(bench.worker.upstream[c.name], c.name).toBeLessThanOrEqual(tool?.cost ?? -1);
    }
  });

  it('builds a tools/call or the plain method of a case', () => {
    expect(requestOf({ name: 'tools/list', method: 'tools/list' }, 1)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(requestOf({ name: 'x', tool: 'whoami' }, 2)).toMatchObject({
      method: 'tools/call',
      params: { name: 'whoami', arguments: {} },
    });
  });
});
