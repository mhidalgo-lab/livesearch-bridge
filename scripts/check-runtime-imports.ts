// SPDX-License-Identifier: Apache-2.0
// Packages marked `"livesearchBridge": { "runtime": "web" }` run on Node and on Workers (ADR-0004): their sources may
// not import `node:*` modules or use `process`, `Buffer` or `require`.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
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
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

let failures = 0;
// Libraries under packages/ and hosts under apps/ (the Worker) can both be web runtime.
for (const group of ['packages', 'apps']) {
  for (const pkg of readdirSync(join(ROOT, group))) {
    const manifest = JSON.parse(readFileSync(join(ROOT, group, pkg, 'package.json'), 'utf8')) as {
      livesearchBridge?: { runtime?: string };
    };
    if (manifest.livesearchBridge?.runtime !== 'web') continue;
    for (const file of walk(join(ROOT, group, pkg, 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const [re, what] of FORBIDDEN) {
        if (re.test(text)) {
          console.error(`${file.slice(ROOT.length)}: ${what} in a web-runtime package (ADR-0004)`);
          failures++;
        }
      }
    }
  }
}
process.exitCode = failures === 0 ? 0 : 1;
