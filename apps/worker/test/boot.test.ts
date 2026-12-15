// SPDX-License-Identifier: Apache-2.0
// Boot, single flight and backoff, run in Node over a real D1 database from Miniflare.
import { KeyRing, seal } from '@livesearch-bridge/auth';
import { silentLogger } from '@livesearch-bridge/core';
import { createSqlStorage } from '@livesearch-bridge/storage';
import type { D1DatabaseLike } from '@livesearch-bridge/storage-d1';
import { createD1Driver } from '@livesearch-bridge/storage-d1';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BACKOFF_MAX_MS, BACKOFF_START_MS, boot, createBooter } from '../src/boot.ts';
import { randomKey } from './keys.ts';

let mf: Miniflare;
let n = 0;
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      compatibilityDate: '2026-12-01',
      d1Databases: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`DB${i}`, `lb-boot-${i}`])),
    }),
  );
  await mf.ready;
}, 60_000);
afterAll(() => mf.dispose());

const freshDb = async (): Promise<D1DatabaseLike> =>
  (await mf.getD1Database(`DB${n++}`)) as unknown as D1DatabaseLike;
const silent = silentLogger;

describe('boot', () => {
  it('migrates an empty database and serves readyz', async () => {
    const DB = await freshDb();
    const { app } = await boot({ DB, LB_MASTER_KEY: randomKey() } as never);
    const res = await app.fetch(new Request('http://x.test/readyz'));
    expect(res.status).toBe(200);
  });

  it('refuses to serve when a stored secret names a key id no configured key has', async () => {
    const DB = await freshDb();
    const other = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const storage = createSqlStorage(createD1Driver(DB));
    await storage.migrate();
    const now = Date.now();
    await storage.createCredential(
      {
        id: 'c1',
        name: 'c1',
        kind: 'storefront-key',
        sealed: await seal(other, 'storefront-key', 'c1', 'some-key-value'),
        hint: '…alue',
        status: 'unknown',
        statusCode: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        audit: {
          at: now,
          requestId: 'r',
          userId: null,
          tokenId: null,
          workspaceId: null,
          scopes: [],
          action: 'admin',
          name: 'seed',
          target: null,
          argNames: [],
          upstreamRequests: 0,
          durationMs: 0,
          outcome: 'ok',
          keyFingerprint: null,
        },
      },
    );
    const key = randomKey();
    await expect(boot({ DB, LB_MASTER_KEY: key } as never)).rejects.toThrow(/none of the configured keys/);
    await expect(boot({ DB, LB_MASTER_KEY: key } as never)).rejects.not.toThrow(key);
  });

  it('needs the D1 binding', async () => {
    await expect(boot({ LB_MASTER_KEY: randomKey() } as never)).rejects.toThrow(/binding DB/);
  });

  it('keeps durable-object limiting for P4-04', async () => {
    const DB = await freshDb();
    await expect(
      boot({ DB, LB_MASTER_KEY: randomKey(), LB_RATE_LIMITER: 'durable-object' } as never),
    ).rejects.toThrow(/not available/);
  });
});

describe('createBooter', () => {
  it('boots once for concurrent callers and then reuses the app', async () => {
    const DB = await freshDb();
    let prepares = 0;
    const counting: D1DatabaseLike = {
      prepare: (q) => {
        prepares++;
        return DB.prepare(q);
      },
      batch: (s) => DB.batch(s),
    };
    const get = createBooter({ DB: counting, LB_MASTER_KEY: randomKey() } as never, { log: silent });
    const states = await Promise.all([get(), get(), get(), get()]);
    expect(new Set(states.map((s) => (s.kind === 'ready' ? s.booted : null))).size).toBe(1);
    const after = prepares;
    expect((await get()).kind).toBe('ready');
    expect(prepares).toBe(after);
  });

  it('backs off 1 s, doubling to 60 s, and retries only after the wait', async () => {
    let t = 1_000_000;
    let attempts = 0;
    const env = {
      get DB() {
        attempts++;
        return undefined;
      },
      LB_MASTER_KEY: randomKey(),
    };
    const get = createBooter(env as never, { now: () => t, log: silent });
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const s = await get();
      expect(s.kind).toBe('unavailable');
      if (s.kind === 'unavailable') waits.push(s.retryAfterSeconds);
      // Inside the window: no new attempt.
      const before = attempts;
      await get();
      expect(attempts).toBe(before);
      t += (waits[waits.length - 1] as number) * 1000;
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
    expect(BACKOFF_START_MS).toBe(1000);
    expect(BACKOFF_MAX_MS).toBe(60_000);
  });
});
