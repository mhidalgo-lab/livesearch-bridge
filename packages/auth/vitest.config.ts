// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

const src = (pkg: string) => fileURLToPath(new URL(`../${pkg}/src/index.ts`, import.meta.url));

export default defineProject({
  resolve: {
    alias: {
      '@livesearch-bridge/core': src('core'),
      '@livesearch-bridge/storage': src('storage'),
    },
  },
  test: { name: 'auth', testTimeout: 20_000 },
});
