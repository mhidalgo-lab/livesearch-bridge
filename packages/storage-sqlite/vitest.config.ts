// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

const src = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineProject({
  resolve: {
    alias: [
      { find: '@livesearch-bridge/storage/testing', replacement: src('../storage/src/testing/contract.ts') },
      { find: '@livesearch-bridge/storage', replacement: src('../storage/src/index.ts') },
      { find: '@livesearch-bridge/core', replacement: src('../core/src/index.ts') },
    ],
  },
  test: { name: 'storage-sqlite', testTimeout: 20_000 },
});
