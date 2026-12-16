// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: {
    alias: {
      ...Object.fromEntries(
        ['core', 'storage', 'storage-d1', 'storage-sqlite', 'auth', 'admin-ui', 'http-app'].map((name) => [
          `@livesearch-bridge/${name}`,
          fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url)),
        ]),
      ),
      // Only workerd provides this module; Node tests of the Durable Object class use a stand-in.
      'cloudflare:workers': fileURLToPath(new URL('./test/cloudflare-workers-stub.ts', import.meta.url)),
    },
  },
  test: { name: 'worker', testTimeout: 30_000, hookTimeout: 60_000 },
});
