// SPDX-License-Identifier: Apache-2.0
// `pnpm build` of the Worker: a dry-run deploy that bundles it into dist/ and uploads nothing. A script instead of
// `VAR=x wrangler ...` in package.json, because that syntax fails under cmd.exe on Windows. Started with Node itself,
// no shell, so it behaves the same everywhere.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const result = spawnSync(process.execPath, [entry, 'deploy', '--dry-run', '--outdir', 'dist'], {
  cwd: here,
  stdio: 'inherit',
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
});
process.exit(result.status ?? 1);
