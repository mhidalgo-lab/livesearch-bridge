// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: {
    alias: {
      '@livesearch-bridge/core': fileURLToPath(new URL('../../packages/core/src/index.ts', import.meta.url)),
      '@livesearch-bridge/storage': fileURLToPath(
        new URL('../../packages/storage/src/index.ts', import.meta.url),
      ),
      '@livesearch-bridge/storage-sqlite': fileURLToPath(
        new URL('../../packages/storage-sqlite/src/index.ts', import.meta.url),
      ),
      '@livesearch-bridge/auth': fileURLToPath(new URL('../../packages/auth/src/index.ts', import.meta.url)),
      '@livesearch-bridge/http-app': fileURLToPath(
        new URL('../../packages/http-app/src/index.ts', import.meta.url),
      ),
    },
  },
  test: { name: 'cli', testTimeout: 30_000 },
});
