// SPDX-License-Identifier: Apache-2.0
// The admin panel renders HTML only through Hono JSX auto-escaping (ADR-0017). This guard fails the lint on anything
// that bypasses it (`raw()`, the `html` helpers, `dangerouslySetInnerHTML`, an `html` template with interpolation) in
// the panel's sources and the HTTP app, and on HTML sinks or dynamic code in the panel's script asset (Trusted Types
// would block them in a browser anyway).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export interface Violation {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const RULES: readonly (readonly [RegExp, string])[] = [
  [/\braw\s*\(/g, '`raw()` renders unescaped HTML'],
  [/\bdangerouslySetInnerHTML\b/g, '`dangerouslySetInnerHTML` renders unescaped HTML'],
  [/['"]hono\/html['"]/g, 'the `hono/html` helpers (`html`, `raw`) bypass JSX escaping'],
  [/\bjsxTemplate\b/g, '`jsxTemplate` bypasses JSX escaping'],
  [/\bhtml\s*`[^`]*\$\{/g, 'an `html` template with interpolation builds unescaped HTML'],
  [/\.(innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(|\bdocument\.write(ln)?\s*\(/g, 'HTML sink'],
  [/\beval\s*\(|\bnew\s+Function\s*\(|\bset(Timeout|Interval)\s*\(\s*['"`]/g, 'dynamic code'],
];

/**
 * `source` with its comments replaced by spaces (newlines kept). A `//` or `/*` inside a string or template literal is
 * not a comment, so a URL in a string cannot hide a later `raw(` on the same line. Quote strings end at a newline, so a
 * stray quote in a regular expression cannot swallow the rest of the file; at worst a comment stays visible, which can
 * only add findings, never hide one.
 */
export function blankComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  const blank = (text: string): string => text.replace(/[^\n]/g, ' ');
  while (i < source.length) {
    const ch = source[i] as string;
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && next !== undefined && next !== '\n') {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = null;
      i++;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
    } else if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(i, stop));
      i = stop;
    } else if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += blank(source.slice(i, stop));
      i = stop;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export function checkSource(file: string, source: string): Violation[] {
  const out: Violation[] = [];
  const lineOf = (index: number): number => source.slice(0, index).split('\n').length;
  // Comments may name the forbidden things (to explain the rule); blank them out, keeping line numbers.
  const code = blankComments(source);
  for (const [re, message] of RULES) {
    for (const m of code.matchAll(re)) out.push({ file, line: lineOf(m.index), message });
  }
  return out;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) files.push(...walk(p));
    else if (/\.(ts|tsx|js)$/.test(entry) && !entry.endsWith('.generated.ts')) files.push(p);
  }
  return files;
}

/** The panel's sources and script asset, and the HTTP app (which mounts it and renders the sign-in pages). */
export const CHECKED_DIRS: readonly string[] = [
  'packages/admin-ui/src',
  'packages/admin-ui/assets',
  'packages/http-app/src',
];

export function checkAll(root: string = ROOT, dirs: readonly string[] = CHECKED_DIRS): Violation[] {
  return dirs.flatMap((dir) =>
    walk(join(root, dir)).flatMap((f) => checkSource(relative(root, f), readFileSync(f, 'utf8'))),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = checkAll();
  for (const v of violations)
    console.error(`${v.file}:${v.line} ${v.message} (ADR-0017: use JSX auto-escaping)`);
  process.exit(violations.length === 0 ? 0 : 1);
}
