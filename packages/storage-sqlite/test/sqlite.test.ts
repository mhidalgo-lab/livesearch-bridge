// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqlStorage } from '@livesearch-bridge/storage';
import { type ContractTarget, storageContract } from '@livesearch-bridge/storage/testing';
import { describe, expect, it } from 'vitest';
import { openSqlite } from '../src/index.ts';

const posix = process.platform !== 'win32';

/** Windows keeps a file locked until it is closed: callers close first, and removal retries. */
function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

storageContract('sqlite :memory:', async (): Promise<ContractTarget> => {
  const driver = openSqlite(':memory:');
  return { driver, storage: createSqlStorage(driver), cleanup: async () => driver.close() };
});

storageContract('sqlite file', async (): Promise<ContractTarget> => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-sqlite-'));
  const driver = openSqlite(join(dir, 'test.db'));
  return {
    driver,
    storage: createSqlStorage(driver),
    cleanup: async () => {
      await driver.close();
      removeDir(dir);
    },
  };
});

describe('sqlite driver', () => {
  it.skipIf(!posix)('creates the database and its WAL files with mode 0600, whatever the umask', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-sqlite-'));
    const path = join(dir, 'perm.db');
    const previous = process.umask(0o000);
    const driver = openSqlite(path);
    try {
      const storage = createSqlStorage(driver);
      await storage.migrate();
      await storage.setSetting('k', 'v');
      expect(statSync(path).mode & 0o777).toBe(0o600);
      for (const suffix of ['-wal', '-shm']) {
        expect(statSync(path + suffix).mode & 0o777).toBe(0o600);
      }
    } finally {
      process.umask(previous);
      await driver.close();
      removeDir(dir);
    }
  });

  it.skipIf(!posix)('tightens an existing file that was too open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-sqlite-'));
    const path = join(dir, 'open.db');
    const first = openSqlite(path);
    await first.run({ sql: 'CREATE TABLE t (a)' });
    await first.close();
    const { chmodSync } = await import('node:fs');
    chmodSync(path, 0o644);
    const second = openSqlite(path);
    try {
      await second.run({ sql: 'INSERT INTO t VALUES (1)' });
      expect(statSync(path).mode & 0o077).toBe(0);
    } finally {
      await second.close();
      removeDir(dir);
    }
  });

  it('uses WAL, foreign keys and a busy timeout on a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-sqlite-'));
    const driver = openSqlite(join(dir, 'p.db'), { busyTimeoutMs: 1234 });
    try {
      const one = async (pragma: string): Promise<unknown> =>
        Object.values((await driver.all<Record<string, unknown>>({ sql: `PRAGMA ${pragma}` }))[0] ?? {})[0];
      expect(await one('journal_mode')).toBe('wal');
      expect(await one('foreign_keys')).toBe(1);
      expect(await one('busy_timeout')).toBe(1234);
      expect(await one('synchronous')).toBe(1);
    } finally {
      await driver.close();
      removeDir(dir);
    }
  });

  it('rolls a batch back on error and round-trips blobs', async () => {
    const driver = openSqlite(':memory:');
    try {
      await driver.run({ sql: 'CREATE TABLE b (id INTEGER PRIMARY KEY, data BLOB)' });
      await expect(
        driver.batch([
          { sql: 'INSERT INTO b (id, data) VALUES (?, ?)', params: [1, new Uint8Array([1, 2, 3])] },
          { sql: 'INSERT INTO b (id, data) VALUES (?, ?)', params: [1, null] },
        ]),
      ).rejects.toThrow(/UNIQUE constraint failed/);
      expect(await driver.all({ sql: 'SELECT id FROM b' })).toEqual([]);
      await driver.run({
        sql: 'INSERT INTO b (id, data) VALUES (?, ?)',
        params: [2, new Uint8Array([9, 8])],
      });
      const [row] = await driver.all<{ data: Uint8Array }>({ sql: 'SELECT data FROM b WHERE id = 2' });
      expect([...(row?.data ?? [])]).toEqual([9, 8]);
      // The connection is usable after the rollback.
      const results = await driver.batch([{ sql: 'UPDATE b SET data = NULL WHERE id = 2' }]);
      expect(results[0]?.changes).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('two connections to one file see each other and wait for locks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-sqlite-'));
    const path = join(dir, 'two.db');
    const a = createSqlStorage(openSqlite(path));
    const b = createSqlStorage(openSqlite(path));
    try {
      await a.migrate();
      expect(await b.migrate()).toBe(await a.schemaVersion());
      await a.setSetting('k', 'from-a');
      expect(await b.getSetting('k')).toBe('from-a');
    } finally {
      await a.close();
      await b.close();
      removeDir(dir);
    }
  });
});
