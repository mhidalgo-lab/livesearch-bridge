// SPDX-License-Identifier: Apache-2.0
// pnpm eval:router [--update]: scores the router over the dataset and compares with baseline.json. A drop below the
// baseline fails; --update records a new baseline (do that in the same change that improves the descriptions).
import { readFileSync, writeFileSync } from 'node:fs';
import { corpus, type Doc, route } from './router.ts';

interface Case {
  readonly q: string;
  readonly tool: string;
  /** Other first calls that are a legitimate step (finding a SKU, reading option ids, looking up a group). */
  readonly also?: readonly string[];
  /** Asked of a server with the write tools listed (ADR-0021). */
  readonly writes?: boolean;
}

const here = new URL('./', import.meta.url);
const { cases } = JSON.parse(readFileSync(new URL('dataset.json', here), 'utf8')) as { cases: Case[] };
const baselinePath = new URL('baseline.json', here);

export function score(
  all: readonly Case[],
  docs: readonly Doc[],
): { top1: number; top3: number; misses: string[] } {
  let top1 = 0;
  let top3 = 0;
  const misses: string[] = [];
  for (const c of all) {
    const ranked = route(c.q, docs);
    const accepted = [c.tool, ...(c.also ?? [])];
    if (accepted.includes(ranked[0] ?? '')) top1++;
    else misses.push(`"${c.q}" → ${ranked[0]} (want ${c.tool})`);
    if (ranked.slice(0, 3).some((t) => accepted.includes(t))) top3++;
  }
  return { top1: top1 / all.length, top3: top3 / all.length, misses };
}

const reads = cases.filter((c) => c.writes !== true);
const writes = cases.filter((c) => c.writes === true);
const round = (n: number) => Math.round(n * 1000) / 1000;

function report(label: string, all: readonly Case[], docs: readonly Doc[]): { top1: number; top3: number } {
  const r = score(all, docs);
  console.log(`${label}: top1 ${round(r.top1)}, top3 ${round(r.top3)} over ${all.length} cases`);
  for (const m of r.misses) console.log(`  miss: ${m}`);
  return { top1: round(r.top1), top3: round(r.top3) };
}

const result = {
  ...report('router', reads, corpus()),
  writes: report('router, writes on', writes, corpus({ writes: true })),
};
// For information: how much the write tools' descriptions crowd the other questions when they are listed.
const crowded = score(reads, corpus({ writes: true }));
console.log(
  `router, other questions with writes on (not gated): top1 ${round(crowded.top1)}, top3 ${round(crowded.top3)}`,
);

type Scores = { top1: number; top3: number };
const below = (now: Scores, base: Scores) => now.top1 < base.top1 || now.top3 < base.top3;

if (process.argv.includes('--update')) {
  writeFileSync(baselinePath, `${JSON.stringify(result, null, 2)}\n`);
  console.log('baseline updated');
} else {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as Scores & { writes: Scores };
  if (below(result, baseline) || below(result.writes, baseline.writes)) {
    console.error(`router: below baseline ${JSON.stringify(baseline)}`);
    process.exitCode = 1;
  }
}
