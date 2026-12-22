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
  alias: Object.fromEntries(
    ['core', 'storage', 'storage-sqlite', 'auth', 'admin-ui', 'http-app'].map((name) => [
      `@livesearch-bridge/${name}`,
      fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url)),
    ]),
  ),
  deps: { alwaysBundle: [/^@livesearch-bridge\//] },
  // Dynamic imports stay separate chunks: the database driver (node:sqlite) loads only when something opens a database.
});
