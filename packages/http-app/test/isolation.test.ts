// SPDX-License-Identifier: Apache-2.0
// P3-14 on the in-process app. The same matrix runs against the built Worker in apps/worker/test (P4-06).
import { nodeTarget } from './harness.ts';
import { defineIsolationMatrix } from './isolation-matrix.ts';

defineIsolationMatrix(nodeTarget);
