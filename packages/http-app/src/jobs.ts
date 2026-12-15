// SPDX-License-Identifier: Apache-2.0
// The scheduled jobs of the Worker host (ADR-0016, P4-07), kept here so they run on any host and are tested without
// one: the audit purge and the master-key re-seal. Each run is bounded, and each job that did something, or failed,
// writes ONE audit row (action `admin`, no user) with its outcome. A run that did nothing writes nothing, so an idle
// server's audit log does not fill with job rows.
import { type KeyRing, rotate } from '@livesearch-bridge/auth';
import type { NewAuditRow, Storage } from '@livesearch-bridge/storage';

const DAY_MS = 86_400_000;

export const AUDIT_PURGE_JOB = 'job.audit-purge';
export const ROTATE_KEYS_JOB = 'job.rotate-keys';
/** Rows per delete chunk and chunks per run of the audit purge: at most 10 000 rows per run. */
export const PURGE_CHUNK_ROWS = 1000;
export const PURGE_MAX_CHUNKS = 10;
/** Records re-sealed per run of the key re-seal. */
export const RESEAL_MAX_RECORDS = 100;

export interface JobDeps {
  readonly storage: Pick<Storage, 'purgeAudit' | 'appendAudit' | 'listSealedPage' | 'resealCredentials'>;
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

/** Deletes audit rows older than the retention, at most `PURGE_MAX_CHUNKS` chunks of `PURGE_CHUNK_ROWS`. */
export async function runAuditPurgeJob(deps: JobDeps): Promise<JobReport> {
  const startedAt = deps.now();
  let report: JobReport;
  try {
    const deleted = await deps.storage.purgeAudit(startedAt - deps.auditRetentionDays * DAY_MS, undefined, {
      chunk: PURGE_CHUNK_ROWS,
      maxChunks: PURGE_MAX_CHUNKS,
    });
    const more = deleted >= PURGE_CHUNK_ROWS * PURGE_MAX_CHUNKS;
    report = {
      job: AUDIT_PURGE_JOB,
      status: 'ok',
      didWork: deleted > 0,
      summary: `deleted=${deleted}${more ? ' more=possible' : ''} retentionDays=${deps.auditRetentionDays}`,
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
