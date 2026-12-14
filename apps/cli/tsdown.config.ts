// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: 'esm',
  platform: 'node',
  dts: false,
  clean: true,
  // The workspace packages are private: bundle them from their sources. Third-party packages stay dependencies.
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
  deps: { alwaysBundle: [/^@livesearch-bridge\//] },
  outputOptions: { inlineDynamicImports: true },
});
