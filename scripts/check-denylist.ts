// SPDX-License-Identifier: Apache-2.0
// Refuses text that names things this repository must never contain: private project names, client names,
// environment ids and similar. The terms live outside the repository, in `.denylist.local` (gitignored, one term per
// line, `#` comments) or in the `LB_DENYLIST` environment variable (comma-separated, for CI secrets). With neither,
// the check passes and says so. Matching is case-insensitive and finds a term anywhere in a file or a file name.
//   node scripts/check-denylist.ts            every tracked and new file
//   node scripts/check-denylist.ts --staged   staged files only (pre-commit hook)
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, repoFiles } from './files.ts';

export function loadTerms(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const terms: string[] = [];
  const local = join(ROOT, '.denylist.local');
  if (existsSync(local)) {
    for (const line of readFileSync(local, 'utf8').split('\n')) {
      const t = line.trim();
      if (t !== '' && !t.startsWith('#')) terms.push(t.toLowerCase());
    }
  }
  for (const t of (env['LB_DENYLIST'] ?? '').split(','))
    if (t.trim() !== '') terms.push(t.trim().toLowerCase());
  return [...new Set(terms)];
}

export function findHits(
  files: readonly { path: string; text: string }[],
  terms: readonly string[],
): string[] {
  const hits: string[] = [];
  for (const f of files) {
    const lowerPath = f.path.toLowerCase();
    const lower = f.text.toLowerCase();
    for (const t of terms) {
      // The term itself is never printed: the output may end up in a public CI log.
      if (lowerPath.includes(t))
        hits.push(`${f.path}: file name matches denylist term #${terms.indexOf(t) + 1}`);
      const at = lower.indexOf(t);
      if (at >= 0)
        hits.push(
          `${f.path}:${lower.slice(0, at).split('\n').length}: matches denylist term #${terms.indexOf(t) + 1}`,
        );
    }
  }
  return hits;
}

function main(): number {
  const terms = loadTerms();
  if (terms.length === 0) {
    console.log('check-denylist: no terms (.denylist.local or LB_DENYLIST); skipped.');
    return 0;
  }
  const staged = process.argv.includes('--staged');
  const paths = staged
    ? execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
        cwd: ROOT,
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean)
    : repoFiles();
  const files = paths
    .filter((p) => p !== '.denylist.local' && existsSync(join(ROOT, p)) && statSync(join(ROOT, p)).isFile())
    .map((p) => {
      const buf = readFileSync(join(ROOT, p));
      return { path: p, text: buf.includes(0) ? '' : buf.toString('utf8') };
    });
  const hits = findHits(files, terms);
  for (const h of hits) console.error(h);
  if (hits.length > 0)
    console.error(`check-denylist: ${hits.length} hit(s). Remove the private references before committing.`);
  return hits.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? ''))
  process.exitCode = main();
