// SPDX-License-Identifier: Apache-2.0
// Every TypeScript and JavaScript source carries the SPDX header (ADR-0003).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, repoFiles } from './files.ts';

const HEADER = 'SPDX-License-Identifier: Apache-2.0';
const missing = repoFiles().filter(
  (f) =>
    /\.(ts|tsx|mjs|js)$/.test(f) &&
    !f.includes('node_modules/') &&
    !readFileSync(join(ROOT, f), 'utf8')
      .split('\n', 3)
      .some((l) => l.includes(HEADER)),
);
for (const f of missing) console.error(`${f}: missing "// ${HEADER}" in the first lines`);
process.exitCode = missing.length === 0 ? 0 : 1;
