// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts', testing: 'src/testing/contract.ts' },
  format: 'esm',
  dts: true,
  clean: true,
});
