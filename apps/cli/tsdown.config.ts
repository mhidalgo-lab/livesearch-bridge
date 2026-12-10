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
  },
  deps: { alwaysBundle: [/^@livesearch-bridge\//] },
  outputOptions: { inlineDynamicImports: true },
});
