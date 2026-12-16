// SPDX-License-Identifier: Apache-2.0
// Packages marked `"livesearchBridge": { "runtime": "web" }` run on Node and on Workers (ADR-0004): their sources may
// not import `node:*` modules or use `process`, `Buffer` or `require`. Covers `.ts` and `.tsx` files.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './files.ts';

const FORBIDDEN: Array<[RegExp, string]> = [
  [/from\s+['"]node:/, 'a node: import'],
  [/import\(\s*['"]node:/, 'a node: import'],
  [/\bprocess\.(env|argv|exit|stdout|stderr|cwd)\b/, 'process'],
  [/\bBuffer\./, 'Buffer'],
  [/\brequire\(/, 'require()'],
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') || p.endsWith('.tsx')) out.push(p);
  }
  return out;
}

/** What a web-runtime source may not contain: one entry per forbidden construct found in `text`. */
export function checkSource(_file: string, text: string): string[] {
  return FORBIDDEN.filter(([re]) => re.test(text)).map(([, what]) => what);
}

/** The `src` directories of every package or app marked `"runtime": "web"`. */
export function webSourceDirs(root: string = ROOT): string[] {
  const dirs: string[] = [];
  // Libraries under packages/ and hosts under apps/ (the Worker) can both be web runtime.
  for (const group of ['packages', 'apps']) {
    for (const pkg of readdirSync(join(root, group))) {
      const manifest = JSON.parse(readFileSync(join(root, group, pkg, 'package.json'), 'utf8')) as {
        livesearchBridge?: { runtime?: string };
      };
      if (manifest.livesearchBridge?.runtime === 'web') dirs.push(join(root, group, pkg, 'src'));
    }
  }
  return dirs;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let failures = 0;
  for (const dir of webSourceDirs()) {
    for (const file of walk(dir)) {
      for (const what of checkSource(file, readFileSync(file, 'utf8'))) {
        console.error(`${file.slice(ROOT.length)}: ${what} in a web-runtime package (ADR-0004)`);
        failures++;
      }
    }
  }
  process.exitCode = failures === 0 ? 0 : 1;
}
