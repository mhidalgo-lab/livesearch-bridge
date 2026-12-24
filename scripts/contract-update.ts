// SPDX-License-Identifier: Apache-2.0
// pnpm contract:update [--breaking]: records the public contract (ADR-0027) in apps/cli/test/fixtures/contract.json.
// Without --breaking a change that removes or narrows something is refused, and nothing is written.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.some((a) => a !== '--breaking')) {
  console.error('Usage: pnpm contract:update [--breaking]');
  process.exit(2);
}
const run = spawnSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run', '--project', 'cli', 'apps/cli/test/contract/contract.test.ts'],
  {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
    env: { ...process.env, CONTRACT_UPDATE: args.includes('--breaking') ? 'breaking' : 'additions' },
  },
);
process.exitCode = run.status ?? 1;
