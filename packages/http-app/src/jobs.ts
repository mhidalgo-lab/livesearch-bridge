// SPDX-License-Identifier: Apache-2.0
// The scheduled jobs of the Worker host (ADR-0016, P4-07), kept here so they run on any host and are tested without
// one: the audit purge and the master-key re-seal. Each run is bounded, and each job that did something, or failed,
// writes ONE audit row (action `admin`, no user) with its outcome. A run that did nothing writes nothing, so an idle
// server's audit log does not fill with job rows.
import { type KeyRing, rotate } from '@livesearch-bridge/auth';
import type { NewAuditRow, Storage } from '@livesearch-bridge/storage';
import { oauthPurged, utcDay } from './audit.ts';

const DAY_MS = 86_400_000;

export const AUDIT_PURGE_JOB = 'job.audit-purge';
export const ROTATE_KEYS_JOB = 'job.rotate-keys';
/**
 * Rows per delete chunk, and the budget of one purge run: it keeps deleting chunk by chunk (one database query each)
 * until it runs out of rows, of chunks or of time. 16 chunks (plus one query each for the per-tool and the daily usage
 * rows, for old changes and for old monitor runs, and one batch of three deletes for expired sign-in state) leave room, in a Workers Free invocation (50 D1
 * queries, ADR-0016), for the boot, the re-seal and the two job rows. At most 16 000 audit rows per run.
 */
export const PURGE_CHUNK_ROWS = 1000;
export const PURGE_MAX_CHUNKS = 16;
export const PURGE_MAX_MS = 20_000;
/** Records re-sealed per run of the key re-seal. */
export const RESEAL_MAX_RECORDS = 100;

export interface JobDeps {
  readonly storage: Pick<
    Storage,
    | 'purgeAudit'
    | 'purgeToolUsage'
    | 'purgeUsage'
    | 'purgeAuthState'
    | 'purgeChanges'
    | 'tasks'
    | 'monitors'
    | 'appendAudit'
    | 'listSealedPage'
    | 'resealCredentials'
  >;
  readonly ring: KeyRing;
  readonly now: () => number;
  readonly auditRetentionDays: number;
}

export type JobStatus = 'ok' | 'partial' | 'error';
export interface JobReport {
  readonly job: typeof AUDIT_PURGE_JOB | typeof ROTATE_KEYS_JOB;
  readonly status: JobStatus;
  /** False for a run that found nothing to do (no audit row). */
  readonly didWork: boolean;
  /** Counts and flags, no values: what the audit row's `target` says. */
  readonly summary: string;
}

/** An error's name only: messages may carry text from the platform or a storage driver. */
const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

function auditRow(
  job: JobReport['job'],
  report: Pick<JobReport, 'status' | 'summary'>,
  at: number,
  durationMs: number,
): NewAuditRow {
  return {
    at,
    requestId: crypto.randomUUID(),
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin',
    name: job,
    target: report.summary,
    argNames: [],
    upstreamRequests: 0,
    durationMs,
    outcome: report.status,
    keyFingerprint: null,
  };
}

async function finish(
  deps: JobDeps,
  job: JobReport['job'],
  report: JobReport,
  startedAt: number,
): Promise<JobReport> {
  if (!report.didWork && report.status === 'ok') return report;
  // The row is written after the work, with its outcome. A failure to write it is returned as an error report.
  try {
    await deps.storage.appendAudit(auditRow(job, report, deps.now(), Math.max(0, deps.now() - startedAt)));
    return report;
  } catch (error) {
    return {
      ...report,
      status: 'error',
      summary: `${report.summary}; audit write failed: ${errorName(error)}`,
    };
  }
}

/** Deletes audit rows older than the retention until none are left or the run's budget (chunks, time) is spent; `partial` when rows may remain. */
export async function runAuditPurgeJob(deps: JobDeps): Promise<JobReport> {
  const startedAt = deps.now();
  let report: JobReport;
  try {
    const before = startedAt - deps.auditRetentionDays * DAY_MS;
    let deleted = 0;
    let more = false;
    let chunks = 0;
    const spent = (): boolean => chunks >= PURGE_MAX_CHUNKS || deps.now() - startedAt >= PURGE_MAX_MS;
    for (;;) {
      if (spent()) {
        more = true; // the budget ended the run while the last chunk was still full
        break;
      }
      const n = await deps.storage.purgeAudit(before, undefined, { chunk: PURGE_CHUNK_ROWS, maxChunks: 1 });
      chunks++;
      deleted += n;
      if (n < PURGE_CHUNK_ROWS) break;
    }
    // The usage counters (per tool and per day) follow the audit retention: one chunk-bounded delete each.
    const toolRows = await deps.storage.purgeToolUsage(utcDay(before), PURGE_CHUNK_ROWS);
    const usageRows = await deps.storage.purgeUsage(utcDay(before), PURGE_CHUNK_ROWS);
    // Changes have their own retention (ADR-0021: how long one can be undone).
    const changeRows = await deps.storage.purgeChanges(startedAt, PURGE_CHUNK_ROWS);
    // Expired MCP tasks and their stored results (ADR-0025): one chunk-bounded delete.
    const taskRows = await deps.storage.tasks.purge(startedAt, PURGE_CHUNK_ROWS);
    // Monitor run history follows the audit retention too (ADR-0022): one chunk-bounded delete.
    const runRows = await deps.storage.monitors.purgeRuns(before, PURGE_CHUNK_ROWS);
    // Sessions, login transactions, setup codes and OAuth state that can no longer be used: batches of bounded
    // deletes, again while a chunk came back full and the run's budget (shared with the audit loop) lasts. OAuth state
    // can grow quickly (codes, rotated tokens, registrations), so one chunk a run could fall behind.
    const auth = { sessions: 0, loginTransactions: 0, setupCodes: 0 };
    let oauthRows = 0;
    let authFull = false;
    for (;;) {
      const r = await deps.storage.purgeAuthState(startedAt, { limit: PURGE_CHUNK_ROWS });
      chunks++;
      auth.sessions += r.sessions;
      auth.loginTransactions += r.loginTransactions;
      auth.setupCodes += r.setupCodes;
      const o = oauthPurged(r, PURGE_CHUNK_ROWS);
      oauthRows += o.rows;
      authFull =
        r.sessions >= PURGE_CHUNK_ROWS ||
        r.loginTransactions >= PURGE_CHUNK_ROWS ||
        r.setupCodes >= PURGE_CHUNK_ROWS ||
        o.full;
      if (!authFull || spent()) break;
    }
    const oauth = { rows: oauthRows };
    const authRows = auth.sessions + auth.loginTransactions + auth.setupCodes + oauth.rows;
    if (
      toolRows >= PURGE_CHUNK_ROWS ||
      usageRows >= PURGE_CHUNK_ROWS ||
      changeRows >= PURGE_CHUNK_ROWS ||
      taskRows >= PURGE_CHUNK_ROWS ||
      runRows >= PURGE_CHUNK_ROWS ||
      authFull
    ) {
      more = true;
    }
    report = {
      job: AUDIT_PURGE_JOB,
      status: more ? 'partial' : 'ok',
      didWork:
        deleted > 0 ||
        toolRows > 0 ||
        usageRows > 0 ||
        changeRows > 0 ||
        taskRows > 0 ||
        runRows > 0 ||
        authRows > 0,
      summary: `deleted=${deleted}${toolRows > 0 ? ` toolUsageDeleted=${toolRows}` : ''}${usageRows > 0 ? ` usageDeleted=${usageRows}` : ''}${changeRows > 0 ? ` changesDeleted=${changeRows}` : ''}${taskRows > 0 ? ` tasksDeleted=${taskRows}` : ''}${runRows > 0 ? ` monitorRunsDeleted=${runRows}` : ''}${authRows > 0 ? ` sessionsDeleted=${auth.sessions} loginsDeleted=${auth.loginTransactions} setupCodesDeleted=${auth.setupCodes}` : ''}${oauth.rows > 0 ? ` oauthDeleted=${oauth.rows}` : ''}${more ? ' more=possible' : ''} retentionDays=${deps.auditRetentionDays}`,
    };
  } catch (error) {
    report = { job: AUDIT_PURGE_JOB, status: 'error', didWork: true, summary: `failed=${errorName(error)}` };
  }
  return finish(deps, AUDIT_PURGE_JOB, report, startedAt);
}

/**
 * Re-seals at most `RESEAL_MAX_RECORDS` stored credentials under the first master key (the sealing key). Uses the same
 * `rotate` as the CLI: a record changed by someone else meanwhile is a conflict, left for the next run, never overwritten.
 */
export async function runRotateKeysJob(deps: JobDeps): Promise<JobReport> {
  const startedAt = deps.now();
  let report: JobReport;
  try {
    const r = await rotate(deps.storage, deps.ring, {
      batchSize: RESEAL_MAX_RECORDS,
      limit: RESEAL_MAX_RECORDS,
    });
    const trouble = r.failed > 0 || r.conflicts > 0;
    report = {
      job: ROTATE_KEYS_JOB,
      status: trouble ? 'partial' : 'ok',
      didWork: r.resealed > 0 || trouble,
      summary: `resealed=${r.resealed} conflicts=${r.conflicts} failed=${r.failed} remaining=${r.remaining}`,
    };
  } catch (error) {
    report = { job: ROTATE_KEYS_JOB, status: 'error', didWork: true, summary: `failed=${errorName(error)}` };
  }
  return finish(deps, ROTATE_KEYS_JOB, report, startedAt);
}

/** Runs both jobs, one after the other; one failing does not stop the other. */
export async function runScheduledJobs(deps: JobDeps): Promise<JobReport[]> {
  return [await runAuditPurgeJob(deps), await runRotateKeysJob(deps)];
}

/** Audit rows for a run that could not start (boot failed): one per job, best effort. */
export async function auditJobsNotRun(
  storage: Pick<Storage, 'appendAudit'>,
  now: number,
  reason: string,
): Promise<void> {
  for (const job of [AUDIT_PURGE_JOB, ROTATE_KEYS_JOB] as const) {
    await storage.appendAudit(auditRow(job, { status: 'error', summary: reason }, now, 0));
  }
}
