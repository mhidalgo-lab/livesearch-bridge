// SPDX-License-Identifier: Apache-2.0
// The built Worker as a target of the shared HTTP suites (P4-06). One Miniflare instance per distinct configuration is
// started on first use and leased to one world at a time: `make` gives a world an empty database by wiping the tables
// (the migration record stays), so it starts as it would on a fresh instance without paying for a restart. A test that
// needs a second world while the first is in use (a change that must not spoil the next test) gets a second instance;
// `close` gives the lease back.
// Node-only: test code, outside the web-runtime sources.
import type { Target, TargetHarness, TargetOptions } from '../../../packages/http-app/test/common.ts';
import { seeders } from '../../../packages/http-app/test/common.ts';
import { startWorker, type WorkerHarness } from './harness.ts';

/** Empties every table the migrations created, in one batch with foreign keys deferred. */
async function wipe(w: WorkerHarness): Promise<void> {
  const db = await w.mf.getD1Database('DB');
  const { results } = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'schema_version'",
    )
    .all<{ name: string }>();
  await db.batch([
    db.prepare('PRAGMA defer_foreign_keys = on'),
    ...results.map((t) => db.prepare(`DELETE FROM "${t.name}"`)),
  ]);
}

export interface WorkerTarget extends Target {
  /** Stops every instance started so far. */
  dispose(): Promise<void>;
}

interface Slot {
  readonly worker: Promise<WorkerHarness>;
  busy: boolean;
}

export function workerTarget(): WorkerTarget {
  const pool = new Map<string, Slot[]>();
  const start = async (options: TargetOptions): Promise<WorkerHarness> => {
    const w = await startWorker(
      {
        // Far above anything the suites send: the limiters are not under test here.
        LB_RATE_LIMIT_PER_MINUTE: '100000',
        LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE: '1000000',
        LB_CACHE: options.cache === true ? 'on' : 'off',
        // The suites offer every tool, which Free's call budget of 8 would hide: they run on the Paid preset.
        LB_PLAN: 'paid',
        LB_CALL_BUDGET: String(options.hardCallBudget ?? 20),
        ...(options.bootstrapSecret === undefined ? {} : { LB_BOOTSTRAP_SECRET: options.bootstrapSecret }),
      },
      {
        rewriteKeys: true,
        distinctClients: true,
        // The four Rate Limiting namespaces are declared (as in wrangler.jsonc) but set far above what the suites send.
        rateLimits: {
          RATE_LIMIT_TOKEN: 1_000_000,
          RATE_LIMIT_USER: 1_000_000,
          RATE_LIMIT_CREDENTIAL: 1_000_000,
          AUTH_FAILURES: 1_000_000,
        },
      },
    );
    await w.storage.migrate();
    return w;
  };
  const lease = (options: TargetOptions): { slot: Slot } => {
    const key = JSON.stringify([
      options.cache === true,
      options.bootstrapSecret ?? '',
      options.hardCallBudget ?? 20,
    ]);
    const slots = pool.get(key) ?? [];
    pool.set(key, slots);
    let slot = slots.find((s) => !s.busy);
    if (slot === undefined) {
      slot = { worker: start(options), busy: false };
      slots.push(slot);
    }
    slot.busy = true;
    return { slot };
  };

  return {
    name: 'worker',
    async make(options = {}) {
      const { slot } = lease(options);
      const w = await slot.worker;
      await wipe(w);
      w.upstreamKeys.length = 0;
      w.logLines.length = 0;
      w.fake.requests.length = 0;
      const clock = { now: () => Date.now() };
      const harness: TargetHarness = {
        storage: w.storage,
        ring: w.ring,
        fake: w.fake,
        upstreamKeys: w.upstreamKeys,
        logLines: w.logLines,
        clock,
        ...seeders(w.storage, w.ring, clock),
        request: (path, init) => w.request(path, init),
        connect: (workspace, token, mode, headers) => w.connect(workspace, token, mode, headers),
        // The instance outlives the world: `dispose` stops it.
        close: async () => {
          slot.busy = false;
        },
      };
      return harness;
    },
    async dispose() {
      const slots = [...pool.values()].flat();
      pool.clear();
      const all = await Promise.allSettled(slots.map((s) => s.worker));
      await Promise.allSettled(all.flatMap((r) => (r.status === 'fulfilled' ? [r.value.close()] : [])));
    },
  };
}
