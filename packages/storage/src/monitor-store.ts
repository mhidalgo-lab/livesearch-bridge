// SPDX-License-Identifier: Apache-2.0
// Search quality monitors (ADR-0022): their definitions, the lease of a run and the stored results. Every method is
// one round trip (a statement or one batch). Changes made by a person carry their audit row, written first and only
// when the change itself applies.
import type { NewAuditRow, RunResult, SqlStatement, SqlValue } from './types.ts';

export type MonitorIntervalMinutes = 60 | 360 | 720 | 1440 | 10080;

export interface MonitorRow {
  readonly id: string;
  readonly workspaceId: string;
  /** The stored scope the monitor is bound to, and its name when it was bound (for display once it is gone). */
  readonly scopeId: string;
  readonly scopeName: string;
  readonly name: string;
  readonly intervalMinutes: MonitorIntervalMinutes;
  /** JSON: the saved `check_search_queries` input. */
  readonly input: string;
  /** JSON: the regression rules. */
  readonly rules: string;
  readonly enabled: boolean;
  /** Our own reason code; set while the runner may not run it. */
  readonly pausedReason: string | null;
  readonly webhookHost: string | null;
  /** Sealed JSON `{url, secret}` of the webhook (seal kind `monitor-webhook`, record id = monitor id). */
  readonly sealed: string | null;
  /** Grows with every change of the definition: a run started before a change writes nothing. */
  readonly revision: number;
  /** Grows when the queries change: stored runs of another value name other queries. */
  readonly inputRevision: number;
  /** JSON: the baselines and broken rules as of the last run. */
  readonly state: string;
  readonly lastStatus: string | null;
  readonly lastRunAt: number | null;
  readonly nextRunAt: number;
  readonly createdBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MonitorRunRow {
  readonly id: string;
  readonly monitorId: string;
  readonly at: number;
  readonly inputRevision: number;
  readonly status: string;
  readonly errorCode: string | null;
  readonly requests: number;
  /** JSON: counts, ranks and transitions. No catalog text. */
  readonly result: string;
  /** JSON: what became of the webhook delivery; null: nothing to deliver, or not delivered yet. */
  readonly delivery: string | null;
}

/** A notification that is not delivered yet (ADR-0029). `id` is the id of the run that made it, if one did. */
export interface MonitorNotice {
  readonly id: string;
  readonly monitorId: string;
  /** The queries the body speaks about: after a change of them it is not sent. */
  readonly inputRevision: number;
  /** The webhook body. No catalog text. */
  readonly body: string;
  readonly createdAt: number;
  /** When to try (again); whoever tries moves it first. */
  readonly nextAt: number;
  /** Requests made so far. */
  readonly attempts: number;
}

/** The fields a change of the definition writes; the others stay. */
export type MonitorPatch = Partial<
  Pick<
    MonitorRow,
    | 'scopeId'
    | 'scopeName'
    | 'name'
    | 'intervalMinutes'
    | 'input'
    | 'rules'
    | 'enabled'
    | 'pausedReason'
    | 'webhookHost'
    | 'sealed'
    | 'inputRevision'
    | 'state'
    | 'lastStatus'
    | 'nextRunAt'
  >
>;

export interface MonitorClaim {
  /** The definition that was read: a changed monitor is not claimed, it is read again. */
  readonly revision: number;
  readonly id: string;
  /** The slot the claimer saw: only one of two claimers that saw it wins. */
  readonly seenNextRunAt: number;
  /** The next slot, written by the claim: a run that dies never repeats its slot. */
  readonly nextRunAt: number;
  readonly token: string;
  readonly leaseUntil: number;
  readonly now: number;
}

export interface MonitorFinish {
  readonly token: string;
  readonly revision: number;
  readonly run: MonitorRunRow;
  readonly state: string;
  /** Set to pause the monitor; then `run` is not stored. */
  readonly pausedReason?: string;
  /** Runs of this monitor kept, this one included. */
  readonly keepRuns: number;
  /** Stored together with the run or the pause, so that a crash cannot lose it. */
  readonly notice?: MonitorNotice | undefined;
}

export interface MonitorStore {
  /** `limit`: the workspace or the server already holds as many monitors as allowed. */
  create(
    row: MonitorRow,
    audit: NewAuditRow,
    max: { readonly perWorkspace: number; readonly total: number },
  ): Promise<'ok' | 'limit'>;
  /** False when the monitor changed since `revision` was read (or is gone). */
  update(
    id: string,
    revision: number,
    patch: MonitorPatch,
    now: number,
    audit: NewAuditRow,
  ): Promise<boolean>;
  delete(id: string, audit: NewAuditRow): Promise<boolean>;
  get(id: string): Promise<MonitorRow | undefined>;
  /** By name; of one workspace when given. At most `total` of `create` rows exist. */
  list(workspaceId?: string): Promise<MonitorRow[]>;
  /** Enabled, not paused, not leased and due, the longest waiting first. */
  due(now: number, limit: number): Promise<MonitorRow[]>;
  /** One statement: true for exactly one of the callers that try the same slot. */
  claim(input: MonitorClaim): Promise<boolean>;
  /** Gives a claimed slot back unused: due again at `dueAt`. */
  release(id: string, token: string, dueAt: number): Promise<void>;
  /**
   * Stores the run, the state and releases the lease, only while the lease and the definition are unchanged. When the
   * definition changed, nothing is stored and the monitor is due again.
   */
  finish(input: MonitorFinish): Promise<boolean>;
  /** Notifications whose time has come, the longest waiting first. */
  dueNotices(now: number, limit: number): Promise<MonitorNotice[]>;
  /** True for exactly one of the callers that saw the same `nextAt`; the others leave it alone. */
  claimNotice(id: string, seenNextAt: number, nextAt: number): Promise<boolean>;
  /** Tried without success: when to try again. `delivery` goes on the run that made it. */
  retryNotice(id: string, nextAt: number, attempts: number, delivery: string): Promise<void>;
  /** Delivered or given up: the notification goes, `delivery` stays on its run. */
  endNotice(id: string, delivery: string): Promise<void>;
  /** Newest first. */
  runs(monitorId: string, limit: number): Promise<MonitorRunRow[]>;
  /** Deletes at most `limit` runs older than `before`; returns how many. */
  purgeRuns(before: number, limit: number): Promise<number>;
}

const MONITOR = [
  'id',
  'workspace_id',
  'scope_id',
  'scope_name',
  'name',
  'interval_minutes',
  'input',
  'rules',
  'enabled',
  'paused_reason',
  'webhook_host',
  'sealed',
  'revision',
  'input_revision',
  'state',
  'last_status',
  'last_run_at',
  'next_run_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;
const RUN = [
  'id',
  'monitor_id',
  'at',
  'input_revision',
  'status',
  'error_code',
  'requests',
  'result',
  'delivery',
] as const;

const NOTICE = ['id', 'monitor_id', 'input_revision', 'body', 'created_at', 'next_at', 'attempts'] as const;

const PATCH_COLUMNS: Record<keyof MonitorPatch, string> = {
  scopeId: 'scope_id',
  scopeName: 'scope_name',
  name: 'name',
  intervalMinutes: 'interval_minutes',
  input: 'input',
  rules: 'rules',
  enabled: 'enabled',
  pausedReason: 'paused_reason',
  webhookHost: 'webhook_host',
  sealed: 'sealed',
  inputRevision: 'input_revision',
  state: 'state',
  lastStatus: 'last_status',
  nextRunAt: 'next_run_at',
};

type Row = Record<string, SqlValue>;
const text = (v: SqlValue | undefined): string => String(v);
const textOrNull = (v: SqlValue | undefined): string | null =>
  v === null || v === undefined ? null : String(v);
const numberOrNull = (v: SqlValue | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

const monitorFrom = (r: Row): MonitorRow => ({
  id: text(r['id']),
  workspaceId: text(r['workspace_id']),
  scopeId: text(r['scope_id']),
  scopeName: text(r['scope_name']),
  name: text(r['name']),
  intervalMinutes: Number(r['interval_minutes']) as MonitorIntervalMinutes,
  input: text(r['input']),
  rules: text(r['rules']),
  enabled: Number(r['enabled']) === 1,
  pausedReason: textOrNull(r['paused_reason']),
  webhookHost: textOrNull(r['webhook_host']),
  sealed: textOrNull(r['sealed']),
  revision: Number(r['revision']),
  inputRevision: Number(r['input_revision']),
  state: text(r['state']),
  lastStatus: textOrNull(r['last_status']),
  lastRunAt: numberOrNull(r['last_run_at']),
  nextRunAt: Number(r['next_run_at']),
  createdBy: textOrNull(r['created_by']),
  createdAt: Number(r['created_at']),
  updatedAt: Number(r['updated_at']),
});

const runFrom = (r: Row): MonitorRunRow => ({
  id: text(r['id']),
  monitorId: text(r['monitor_id']),
  at: Number(r['at']),
  inputRevision: Number(r['input_revision']),
  status: text(r['status']),
  errorCode: textOrNull(r['error_code']),
  requests: Number(r['requests']),
  result: text(r['result']),
  delivery: textOrNull(r['delivery']),
});

const noticeFrom = (r: Row): MonitorNotice => ({
  id: text(r['id']),
  monitorId: text(r['monitor_id']),
  inputRevision: Number(r['input_revision']),
  body: text(r['body']),
  createdAt: Number(r['created_at']),
  nextAt: Number(r['next_at']),
  attempts: Number(r['attempts']),
});

export interface MonitorSql {
  all(statement: SqlStatement): Promise<Row[]>;
  run(statement: SqlStatement): Promise<RunResult>;
  batch(statements: readonly SqlStatement[]): Promise<RunResult[]>;
  /** The audit row, inserted only while `cond` holds. */
  auditWhere(audit: NewAuditRow, cond: { sql: string; params: SqlValue[] }): SqlStatement;
}

const marks = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

export function createMonitorStore(db: MonitorSql): MonitorStore {
  const select = `SELECT ${MONITOR.join(', ')} FROM monitors`;
  return {
    async create(m, audit, max) {
      const room = {
        sql: '(SELECT COUNT(*) FROM monitors WHERE workspace_id = ?) < ? AND (SELECT COUNT(*) FROM monitors) < ?',
        params: [m.workspaceId, max.perWorkspace, max.total] as SqlValue[],
      };
      const values: SqlValue[] = [
        m.id,
        m.workspaceId,
        m.scopeId,
        m.scopeName,
        m.name,
        m.intervalMinutes,
        m.input,
        m.rules,
        m.enabled ? 1 : 0,
        m.pausedReason,
        m.webhookHost,
        m.sealed,
        m.revision,
        m.inputRevision,
        m.state,
        m.lastStatus,
        m.lastRunAt,
        m.nextRunAt,
        m.createdBy,
        m.createdAt,
        m.updatedAt,
      ];
      const results = await db.batch([
        db.auditWhere(audit, room),
        {
          sql: `INSERT INTO monitors (${MONITOR.join(', ')}) SELECT ${marks(MONITOR.length)} WHERE ${room.sql}`,
          params: [...values, ...room.params],
        },
      ]);
      return (results[1]?.changes ?? 0) > 0 ? 'ok' : 'limit';
    },
    async update(id, revision, patch, now, audit) {
      const sets: string[] = [];
      const params: SqlValue[] = [];
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        sets.push(`${PATCH_COLUMNS[key as keyof MonitorPatch]} = ?`);
        params.push(typeof value === 'boolean' ? (value ? 1 : 0) : (value as SqlValue));
      }
      const guard = {
        sql: 'EXISTS (SELECT 1 FROM monitors WHERE id = ? AND revision = ?)',
        params: [id, revision] as SqlValue[],
      };
      const results = await db.batch([
        db.auditWhere(audit, guard),
        // The history of another scope goes with it: who may read the new scope may not have had the old one.
        ...(patch.scopeId === undefined
          ? []
          : ['monitor_runs', 'monitor_outbox'].map((table) => ({
              sql: `DELETE FROM ${table} WHERE monitor_id = ? AND EXISTS (SELECT 1 FROM monitors WHERE id = ? AND revision = ? AND scope_id <> ?)`,
              params: [id, id, revision, patch.scopeId] as SqlValue[],
            }))),
        {
          sql: `UPDATE monitors SET ${[...sets, 'revision = revision + 1', 'updated_at = ?'].join(', ')} WHERE id = ? AND revision = ?`,
          params: [...params, now, id, revision],
        },
      ]);
      return (results.at(-1)?.changes ?? 0) > 0;
    },
    async delete(id, audit) {
      const results = await db.batch([
        db.auditWhere(audit, { sql: 'EXISTS (SELECT 1 FROM monitors WHERE id = ?)', params: [id] }),
        { sql: 'DELETE FROM monitor_runs WHERE monitor_id = ?', params: [id] },
        { sql: 'DELETE FROM monitor_outbox WHERE monitor_id = ?', params: [id] },
        { sql: 'DELETE FROM monitors WHERE id = ?', params: [id] },
      ]);
      return (results[3]?.changes ?? 0) > 0;
    },
    async get(id) {
      const [row] = await db.all({ sql: `${select} WHERE id = ?`, params: [id] });
      return row && monitorFrom(row);
    },
    async list(workspaceId) {
      const rows = await db.all(
        workspaceId === undefined
          ? { sql: `${select} ORDER BY name, id` }
          : { sql: `${select} WHERE workspace_id = ? ORDER BY name, id`, params: [workspaceId] },
      );
      return rows.map(monitorFrom);
    },
    async due(now, limit) {
      const rows = await db.all({
        sql: `${select} WHERE enabled = 1 AND paused_reason IS NULL AND next_run_at <= ?
              AND (lease_until IS NULL OR lease_until <= ?) ORDER BY next_run_at, id LIMIT ?`,
        params: [now, now, limit],
      });
      return rows.map(monitorFrom);
    },
    async claim(c) {
      const result = await db.run({
        sql: `UPDATE monitors SET lease_token = ?, lease_until = ?, next_run_at = ?
              WHERE id = ? AND revision = ? AND enabled = 1 AND paused_reason IS NULL AND next_run_at = ? AND next_run_at <= ?
              AND (lease_until IS NULL OR lease_until <= ?)`,
        params: [c.token, c.leaseUntil, c.nextRunAt, c.id, c.revision, c.seenNextRunAt, c.now, c.now],
      });
      return result.changes > 0;
    },
    async finish({ token, revision, run, state, pausedReason, keepRuns, notice }) {
      const held = 'id = ? AND lease_token = ? AND revision = ?';
      const holds: SqlValue[] = [run.monitorId, token, revision];
      const release: SqlStatement = {
        // Changed while it ran: the result is dropped, so the monitor is due again at once.
        sql: `UPDATE monitors SET lease_token = NULL, lease_until = NULL,
              next_run_at = CASE WHEN revision = ? THEN next_run_at ELSE ? END WHERE id = ? AND lease_token = ?`,
        params: [revision, run.at, run.monitorId, token],
      };
      const announce: SqlStatement[] =
        notice === undefined
          ? []
          : [
              {
                sql: `INSERT INTO monitor_outbox (${NOTICE.join(', ')}) SELECT ${marks(NOTICE.length)}
                      WHERE EXISTS (SELECT 1 FROM monitors WHERE ${held})`,
                params: [
                  notice.id,
                  notice.monitorId,
                  notice.inputRevision,
                  notice.body,
                  notice.createdAt,
                  notice.nextAt,
                  notice.attempts,
                  ...holds,
                ],
              },
            ];
      if (pausedReason !== undefined) {
        const results = await db.batch([
          {
            sql: `UPDATE monitors SET paused_reason = ?, state = ? WHERE ${held}`,
            params: [pausedReason, state, ...holds],
          },
          ...announce,
          release,
        ]);
        return (results[0]?.changes ?? 0) > 0;
      }
      const results = await db.batch([
        {
          sql: `INSERT INTO monitor_runs (${RUN.join(', ')}) SELECT ${marks(RUN.length)}
                WHERE EXISTS (SELECT 1 FROM monitors WHERE ${held})`,
          params: [
            run.id,
            run.monitorId,
            run.at,
            run.inputRevision,
            run.status,
            run.errorCode,
            run.requests,
            run.result,
            run.delivery,
            ...holds,
          ],
        },
        {
          sql: `UPDATE monitors SET state = ?, last_status = ?, last_run_at = ? WHERE ${held}`,
          params: [state, run.status, run.at, ...holds],
        },
        ...announce,
        release,
        {
          sql: `DELETE FROM monitor_runs WHERE monitor_id = ? AND id NOT IN
                (SELECT id FROM monitor_runs WHERE monitor_id = ? ORDER BY at DESC, id DESC LIMIT ?)`,
          params: [run.monitorId, run.monitorId, keepRuns],
        },
      ]);
      return (results[0]?.changes ?? 0) > 0;
    },
    async release(id, token, dueAt) {
      await db.run({
        sql: 'UPDATE monitors SET lease_token = NULL, lease_until = NULL, next_run_at = ? WHERE id = ? AND lease_token = ?',
        params: [dueAt, id, token],
      });
    },
    async dueNotices(now, limit) {
      const rows = await db.all({
        sql: `SELECT ${NOTICE.join(', ')} FROM monitor_outbox WHERE next_at <= ? ORDER BY next_at, id LIMIT ?`,
        params: [now, limit],
      });
      return rows.map(noticeFrom);
    },
    async claimNotice(id, seenNextAt, nextAt) {
      const result = await db.run({
        sql: 'UPDATE monitor_outbox SET next_at = ? WHERE id = ? AND next_at = ?',
        params: [nextAt, id, seenNextAt],
      });
      return result.changes > 0;
    },
    async retryNotice(id, nextAt, attempts, delivery) {
      await db.batch([
        {
          sql: 'UPDATE monitor_outbox SET next_at = ?, attempts = ? WHERE id = ?',
          params: [nextAt, attempts, id],
        },
        { sql: 'UPDATE monitor_runs SET delivery = ? WHERE id = ?', params: [delivery, id] },
      ]);
    },
    async endNotice(id, delivery) {
      await db.batch([
        { sql: 'DELETE FROM monitor_outbox WHERE id = ?', params: [id] },
        { sql: 'UPDATE monitor_runs SET delivery = ? WHERE id = ?', params: [delivery, id] },
      ]);
    },
    async runs(monitorId, limit) {
      const rows = await db.all({
        sql: `SELECT ${RUN.join(', ')} FROM monitor_runs WHERE monitor_id = ? ORDER BY at DESC, id DESC LIMIT ?`,
        params: [monitorId, limit],
      });
      return rows.map(runFrom);
    },
    async purgeRuns(before, limit) {
      const result = await db.run({
        sql: 'DELETE FROM monitor_runs WHERE id IN (SELECT id FROM monitor_runs WHERE at < ? LIMIT ?)',
        params: [before, limit],
      });
      return result.changes;
    },
  };
}
