// SPDX-License-Identifier: Apache-2.0
// A deterministic stand-in for a model choosing a tool: BM25 over each tool's name, title and description. It is
// not a model; it catches descriptions that drift so far apart from the questions they answer that even lexical
// matching fails, and descriptions that start to overlap. The paid check is scripts/eval-llm.ts.
import { CORE_TOOLS } from '../../packages/core/src/index.ts';

const STOP = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'of',
  'for',
  'to',
  'in',
  'on',
  'and',
  'or',
  'what',
  'which',
  'do',
  'does',
  'i',
  'my',
  'me',
  'this',
  'with',
  'by',
  'it',
  'its',
  'when',
  'can',
  'get',
  'show',
]);

export function tokens(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/_/g, ' ')
      .match(/[a-z0-9]+/g) ?? []
  )
    .filter((t) => !STOP.has(t))
    .map((t) => t.replace(/(ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')));
}

export interface Doc {
  readonly name: string;
  readonly terms: string[];
}

/** A description without the sentences that point at other tools: those describe the other tool, not this one. */
export function ownText(description: string, others: readonly string[]): string {
  return description
    .split(/(?<=\.)\s+/)
    .filter((sentence) => !others.some((o) => sentence.includes(o)))
    .join(' ');
}

/** The tools a server lists: the write tools only where writes are on (ADR-0021). */
export function corpus(options: { writes?: boolean } = {}): Doc[] {
  const tools = CORE_TOOLS.filter((t) => options.writes === true || t.group !== 'writes');
  const names = tools.map((t) => t.name);
  return tools.map((t) => ({
    name: t.name,
    terms: tokens(
      `${t.name} ${t.title} ${ownText(
        t.description,
        names.filter((n) => n !== t.name),
      )}`,
    ),
  }));
}

export function route(question: string, docs: readonly Doc[] = corpus()): string[] {
  const k1 = 1.2;
  const b = 0.75;
  const avg = docs.reduce((n, d) => n + d.terms.length, 0) / docs.length;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d.terms)) df.set(t, (df.get(t) ?? 0) + 1);
  const q = tokens(question);
  const scored = docs.map((d) => {
    let score = 0;
    for (const t of q) {
      const tf = d.terms.filter((x) => x === t).length;
      if (tf === 0) continue;
      const idf = Math.log(1 + (docs.length - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
      score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.terms.length) / avg));
    }
    return { name: d.name, score };
  });
  return scored.sort((x, y) => y.score - x.score || x.name.localeCompare(y.name)).map((s) => s.name);
}
