// SPDX-License-Identifier: Apache-2.0
// `SqlDriver` over the built-in `node:sqlite` (no native dependency). Node only (ADR-0015). The API is synchronous,
// so each driver call runs to completion without interleaving: `batch` cannot be split by another call.
import { chmodSync, closeSync, fchmodSync, openSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { RunResult, SqlDriver, SqlStatement, SqlValue } from '@livesearch-bridge/storage';

export interface OpenSqliteOptions {
  /** Milliseconds to wait for a lock held by another connection. Default 5000. */
  readonly busyTimeoutMs?: number;
}

const POSIX = process.platform !== 'win32';

/** Owner read/write only, for the database and its WAL side files (they hold sealed keys and the audit log). */
function restrict(path: string): boolean {
  if (!POSIX) return true;
  let all = true;
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      chmodSync(file, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      all = false;
    }
  }
  return all;
}

function bind(params: readonly SqlValue[] | undefined): SqlValue[] {
  return params ? [...params] : [];
}

export function openSqlite(path: string, options: OpenSqliteOptions = {}): SqlDriver {
  const inMemory = path === ':memory:';
  if (!inMemory && POSIX) {
    // Create it private before SQLite does (SQLite would use the umask), and tighten an existing file through the
    // same descriptor, so nothing can swap the file between a check and the change.
    const fd = openSync(path, 'a', 0o600);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))}`);
  db.exec('PRAGMA foreign_keys = ON');
  if (!inMemory) db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');

  let restricted = inMemory;
  const secure = (): void => {
    if (!restricted) restricted = restrict(path);
  };
  secure();

  const cache = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let stmt = cache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      cache.set(sql, stmt);
    }
    return stmt;
  };

  const exec = (s: SqlStatement): RunResult => {
    const r = prepare(s.sql).run(...bind(s.params));
    return { changes: Number(r.changes), lastRowId: Number(r.lastInsertRowid) };
  };

  return {
    async all<T>(s: SqlStatement): Promise<T[]> {
      const rows = prepare(s.sql).all(...bind(s.params)) as T[];
      secure();
      return rows;
    },
    async run(s) {
      const r = exec(s);
      secure();
      return r;
    },
    async batch(statements) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(exec);
        db.exec('COMMIT');
        secure();
        return results;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // The transaction may already be gone (for example after SQLITE_FULL); the original error matters.
        }
        throw error;
      }
    },
    async close() {
      if (!db.isOpen) return;
      cache.clear();
      db.close();
    },
  };
}
