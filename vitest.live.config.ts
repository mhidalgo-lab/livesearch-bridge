// SPDX-License-Identifier: Apache-2.0
// The live suite against a Live Search sandbox. Never part of `pnpm test`; never on fork PRs.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@livesearch-bridge/core': src('core'),
    },
  },
  test: {
    include: ['live/**/*.live.test.ts'],
    testTimeout: 60_000,
    // One request at a time against a data space we may not own.
    fileParallelism: false,
  },
});
