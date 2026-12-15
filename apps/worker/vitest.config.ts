// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: {
    alias: Object.fromEntries(
      ['core', 'storage', 'storage-d1', 'storage-sqlite', 'auth', 'http-app'].map((name) => [
        `@livesearch-bridge/${name}`,
        fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url)),
      ]),
    ),
  },
  test: { name: 'worker', testTimeout: 30_000, hookTimeout: 60_000 },
});
