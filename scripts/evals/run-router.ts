// SPDX-License-Identifier: Apache-2.0
// pnpm eval:router [--update]: scores the router over the dataset and compares with baseline.json. A drop below the
// baseline fails; --update records a new baseline (do that in the same change that improves the descriptions).
import { readFileSync, writeFileSync } from 'node:fs';
import { route } from './router.ts';

interface Case {
  readonly q: string;
  readonly tool: string;
  /** Other first calls that are a legitimate step (finding a SKU, reading option ids, looking up a group). */
  readonly also?: readonly string[];
}

const here = new URL('./', import.meta.url);
const { cases } = JSON.parse(readFileSync(new URL('dataset.json', here), 'utf8')) as { cases: Case[] };
const baselinePath = new URL('baseline.json', here);

export function score(all: readonly Case[]): { top1: number; top3: number; misses: string[] } {
  let top1 = 0;
  let top3 = 0;
  const misses: string[] = [];
  for (const c of all) {
    const ranked = route(c.q);
    const accepted = [c.tool, ...(c.also ?? [])];
    if (accepted.includes(ranked[0] ?? '')) top1++;
    else misses.push(`"${c.q}" → ${ranked[0]} (want ${c.tool})`);
    if (ranked.slice(0, 3).some((t) => accepted.includes(t))) top3++;
  }
  return { top1: top1 / all.length, top3: top3 / all.length, misses };
}

const result = score(cases);
const round = (n: number) => Math.round(n * 1000) / 1000;
console.log(`router: top1 ${round(result.top1)}, top3 ${round(result.top3)} over ${cases.length} cases`);
for (const m of result.misses) console.log(`  miss: ${m}`);

if (process.argv.includes('--update')) {
  writeFileSync(
    baselinePath,
    `${JSON.stringify({ top1: round(result.top1), top3: round(result.top3) }, null, 2)}\n`,
  );
  console.log('baseline updated');
} else {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as { top1: number; top3: number };
  if (round(result.top1) < baseline.top1 || round(result.top3) < baseline.top3) {
    console.error(`router: below baseline (top1 ${baseline.top1}, top3 ${baseline.top3})`);
    process.exitCode = 1;
  }
}
