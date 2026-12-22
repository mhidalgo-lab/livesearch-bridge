// SPDX-License-Identifier: Apache-2.0
// The change store of stdio: the team server's storage in a local SQLite file (ADR-0021). The database driver is
// imported here, when the store is first opened, and nowhere earlier.
import { CHANGE_RETENTION_MS } from '@livesearch-bridge/core';
import { prepareStore, type StoreOpener } from './writes.ts';

export const openChangeStore: StoreOpener = async (path, now) => {
  prepareStore(path);
  const [{ openSqlite }, { changeStore, createSqlStorage }] = await Promise.all([
    import('@livesearch-bridge/storage-sqlite'),
    import('@livesearch-bridge/storage'),
  ]);
  const storage = createSqlStorage(openSqlite(path));
  try {
    await storage.migrate();
    // Changes past the time they can be undone go when the store opens, a chunk at a time.
    while ((await storage.purgeChanges(now - CHANGE_RETENTION_MS)) > 0);
  } catch (error) {
    await storage.close();
    throw error;
  }
  return {
    // One person at one machine: the audit row of a change has no user, token or session.
    bind: (requestId) =>
      changeStore(storage, () => ({
        requestId,
        userId: null,
        tokenId: null,
        connectionId: null,
        sessionId: null,
      })),
    close: () => storage.close(),
  };
};
