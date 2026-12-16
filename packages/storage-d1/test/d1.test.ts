// SPDX-License-Identifier: Apache-2.0
import { createSqlStorage, currentVersion, LATEST_VERSION, migrate } from '@livesearch-bridge/storage';
import { type ContractTarget, storageContract } from '@livesearch-bridge/storage/testing';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createD1Driver, D1_MAX_BOUND_PARAMETERS, type D1DatabaseLike } from '../src/index.ts';

let mf: Miniflare;
let counter = 0;

beforeAll(async () => {
  // One Miniflare for the file; every test gets its own database through a distinct binding.
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      compatibilityDate: '2026-12-01',
      d1Databases: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`DB${i}`, `lb-test-${i}`])),
    }),
  );
  await mf.ready;
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

async function freshDb(): Promise<ReturnType<typeof createD1Driver>> {
  // Fresh database per call: tables of the previous user are dropped by using a new binding.
  const db = await mf.getD1Database(`DB${counter++}`);
  return createD1Driver(db as never);
}

storageContract('d1 (Miniflare)', async (): Promise<ContractTarget> => {
  const driver = await freshDb();
  return { driver, storage: createSqlStorage(driver), cleanup: async () => driver.close() };
});

describe('d1 driver', () => {
  it('runs the shared migrations and reports the version', async () => {
    const driver = await freshDb();
    expect(await currentVersion(driver)).toBe(0);
    expect(await migrate(driver)).toBe(LATEST_VERSION);
    expect(await currentVersion(driver)).toBe(LATEST_VERSION);
    expect(await migrate(driver)).toBe(LATEST_VERSION);
  });

  it('maps changes and last row id, and batches atomically', async () => {
    const driver = await freshDb();
    await driver.run({ sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE)' });
    const r = await driver.run({ sql: 'INSERT INTO t (v) VALUES (?)', params: ['a'] });
    expect(r).toEqual({ changes: 1, lastRowId: 1 });
    await expect(
      driver.batch([
        { sql: 'INSERT INTO t (v) VALUES (?)', params: ['b'] },
        { sql: 'INSERT INTO t (v) VALUES (?)', params: ['a'] },
      ]),
    ).rejects.toThrow();
    expect(await driver.all({ sql: 'SELECT v FROM t ORDER BY id' })).toEqual([{ v: 'a' }]);
    const results = await driver.batch([{ sql: "UPDATE t SET v = 'z'" }]);
    expect(results[0]?.changes).toBe(1);
    expect(await driver.batch([])).toEqual([]);
  });

  it('refuses a statement above the bound-parameter limit before sending it', async () => {
    const driver = await freshDb();
    const params = Array.from({ length: D1_MAX_BOUND_PARAMETERS + 1 }, () => 1);
    await expect(driver.all({ sql: 'SELECT 1', params })).rejects.toThrow(/allows 100/);
  });

  it('resolves access and finds a token in one D1 query each', async () => {
    const db = (await mf.getD1Database(`DB${counter++}`)) as unknown as D1DatabaseLike;
    let prepared = 0;
    const counting: D1DatabaseLike = {
      prepare: (q) => {
        prepared++;
        return db.prepare(q);
      },
      batch: (s) => db.batch(s),
    };
    const storage = createSqlStorage(createD1Driver(counting));
    await storage.migrate();
    prepared = 0;
    expect(await storage.loadAccess('nobody', 'default')).toBeUndefined();
    expect(prepared).toBe(1);
    prepared = 0;
    expect(await storage.findTokenByPrefix('ABCDEFGH')).toBeUndefined();
    expect(prepared).toBe(1);
  });
});
