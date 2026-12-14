// SPDX-License-Identifier: Apache-2.0
// pnpm docs:admin-api [--check] — writes docs/reference/admin-api.openapi.json from the admin route table, so the
// published contract cannot drift. Run through `node --conditions=source` (the workspace packages resolve to sources).
import { readFileSync, writeFileSync } from 'node:fs';
import { adminOpenApi } from '../packages/http-app/src/admin/routes.ts';

const target = new URL('../docs/reference/admin-api.openapi.json', import.meta.url);
const content = `${JSON.stringify(adminOpenApi(), null, 2)}\n`;

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(target, 'utf8');
  } catch {
    // missing counts as stale
  }
  if (current !== content) {
    console.error('docs/reference/admin-api.openapi.json is stale. Run: pnpm docs:admin-api');
    process.exitCode = 1;
  }
} else {
  writeFileSync(target, content);
  console.log('Wrote docs/reference/admin-api.openapi.json');
}
