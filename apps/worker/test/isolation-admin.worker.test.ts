// SPDX-License-Identifier: Apache-2.0
// P4-06: the P3-14 admin API matrix and bootstrap route against the built Worker in Miniflare (workerd), D1 and the fake Live Search. The cases are generated in
// `packages/http-app/test` and run there against the in-process app; the Worker gets all of them, not a sample. One
// file per part so Vitest runs them in parallel, each with its own Miniflare instances.
import { afterAll } from 'vitest';
import { defineAdminIsolationMatrix } from '../../../packages/http-app/test/isolation-admin-matrix.ts';
import { removeBundle } from './harness.ts';
import { workerTarget } from './target.ts';

const target = workerTarget();
afterAll(async () => {
  await target.dispose();
  await removeBundle();
});

defineAdminIsolationMatrix(target);
