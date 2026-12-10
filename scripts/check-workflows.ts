// SPDX-License-Identifier: Apache-2.0
// GitHub Actions hygiene: every `uses:` is pinned by a full commit SHA, every workflow declares `permissions:`, and
// none uses `pull_request_target`.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './files.ts';

const dir = join(ROOT, '.github', 'workflows');
let failures = 0;
const fail = (msg: string) => {
  console.error(msg);
  failures++;
};
if (existsSync(dir)) {
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const text = readFileSync(join(dir, name), 'utf8');
    if (!/^permissions:/m.test(text)) fail(`${name}: no top-level permissions block`);
    if (/pull_request_target/.test(text)) fail(`${name}: pull_request_target is not allowed`);
    for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) {
      const ref = m[1] ?? '';
      if (ref.startsWith('./')) continue;
      if (!/@[0-9a-f]{40}$/.test(ref)) fail(`${name}: "${ref}" is not pinned by a full commit SHA`);
    }
  }
}
process.exitCode = failures === 0 ? 0 : 1;
