// SPDX-License-Identifier: Apache-2.0
// Copies docs/ into the site, then runs Astro (`build` by default, or `dev`) with its usage telemetry turned off.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from '../files.ts';
import { syncDocs } from './sync.ts';

const command = process.argv[2] ?? 'build';
if (syncDocs()) {
  const site = join(ROOT, 'site');
  const astro = join(site, 'node_modules', 'astro', 'bin', 'astro.mjs');
  const { status } = spawnSync(process.execPath, [astro, command], {
    cwd: site,
    stdio: 'inherit',
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
  });
  process.exitCode = status ?? 1;
} else {
  process.exitCode = 1;
}
