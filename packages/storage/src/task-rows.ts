// SPDX-License-Identifier: Apache-2.0
// The `mcp_tasks` table (ADR-0025).
import type { SqlDriver, SqlValue, TaskRow, TaskStorage } from './types.ts';

const COLUMNS = [
  'id',
  'user_id',
  'workspace_id',
  'principal',
  'tool',
  'scopes',
  'status',
  'progress',
  'result',
  'message',
  'created_at',
  'updated_at',
  'lease_until',
  'expires_at',
].join(', ');

/** Expired tasks deleted by one `purge`. */
const PURGE_CHUNK = 1000;
/** Expired tasks deleted when one is made: more than are made, so they never pile up. */
const PURGE_ON_CREATE = 20;

const fromRow = (r: Record<string, SqlValue>): TaskRow => ({
  id: String(r['id']),
  userId: String(r['user_id']),
  workspaceId: String(r['workspace_id']),
  principal: String(r['principal']),
  tool: String(r['tool']),
  scopes: String(r['scopes']),
  status: String(r['status']) as TaskRow['status'],
  progress: Number(r['progress']),
  result: r['result'] === null ? null : String(r['result']),
  message: r['message'] === null ? null : String(r['message']),
  createdAt: Number(r['created_at']),
  updatedAt: Number(r['updated_at']),
  leaseUntil: Number(r['lease_until']),
  expiresAt: Number(r['expires_at']),
});

export function createTaskStorage(driver: SqlDriver): TaskStorage {
  const changed = async (sql: string, params: SqlValue[]): Promise<boolean> =>
    (await driver.run({ sql, params })).changes > 0;
  return {
    async create(row, limits) {
      // Expired results go with the next task made, not only with the scheduled purge. The caps are part of the insert,
      // so two calls cannot both pass them.
      const results = await driver.batch([
        {
          sql: 'DELETE FROM mcp_tasks WHERE id IN (SELECT id FROM mcp_tasks WHERE expires_at <= ? LIMIT ?)',
          params: [row.createdAt, PURGE_ON_CREATE],
        },
        {
          sql: `INSERT INTO mcp_tasks (${COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT COUNT(*) FROM mcp_tasks WHERE user_id = ? AND status = 'working' AND lease_until >= ? AND expires_at > ?) < ?
            AND (SELECT COUNT(*) FROM mcp_tasks WHERE user_id = ? AND expires_at > ?) < ?`,
          params: [
            row.id,
            row.userId,
            row.workspaceId,
            row.principal,
            row.tool,
            row.scopes,
            row.status,
            row.progress,
            row.result,
            row.message,
            row.createdAt,
            row.updatedAt,
            row.leaseUntil,
            row.expiresAt,
            row.userId,
            row.createdAt,
            row.createdAt,
            limits.maxRunning,
            row.userId,
            row.createdAt,
            limits.maxKept,
          ],
        },
      ]);
      return (results[1]?.changes ?? 0) > 0;
    },
    async get(id, principal, now, lostMessage) {
      const read = async (): Promise<TaskRow | undefined> => {
        const rows = await driver.all<Record<string, SqlValue>>({
          sql: `SELECT ${COLUMNS} FROM mcp_tasks WHERE id = ? AND principal = ? AND expires_at > ?`,
          params: [id, principal, now],
        });
        return rows[0] === undefined ? undefined : fromRow(rows[0]);
      };
      const row = await read();
      if (row === undefined || row.status !== 'working' || row.leaseUntil >= now) return row;
      await driver.run({
        sql: `UPDATE mcp_tasks SET status = 'failed', message = ?, updated_at = ?
          WHERE id = ? AND status = 'working' AND lease_until < ?`,
        params: [lostMessage, now, id, now],
      });
      return read();
    },
    renew: (id, now, leaseUntil, attempts) =>
      changed(
        `UPDATE mcp_tasks SET lease_until = ?, updated_at = ?, progress = progress + ?
          WHERE id = ? AND status = 'working' AND lease_until >= ?`,
        [leaseUntil, now, attempts, id, now],
      ),
    settle: (id, end) =>
      changed(
        `UPDATE mcp_tasks SET status = ?, result = ?, message = ?, updated_at = ?
          WHERE id = ? AND status = 'working' AND lease_until >= ?`,
        [end.status, end.result, end.message, end.now, id, end.now],
      ),
    cancel: (id, principal, now) =>
      changed(
        `UPDATE mcp_tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND principal = ? AND status = 'working'`,
        [now, id, principal],
      ),
    async purge(now, limit = PURGE_CHUNK) {
      const r = await driver.run({
        sql: 'DELETE FROM mcp_tasks WHERE id IN (SELECT id FROM mcp_tasks WHERE expires_at <= ? LIMIT ?)',
        params: [now, limit],
      });
      return r.changes;
    },
  };
}
