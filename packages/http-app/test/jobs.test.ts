// SPDX-License-Identifier: Apache-2.0
// The audit purge job's per-run budget (ADR-0016): it loops until the rows are gone or the budget (database queries,
// time) is spent, and says `partial` when rows may remain.
import { KeyRing } from '@livesearch-bridge/auth';
import type { Storage } from '@livesearch-bridge/storage';
import { describe, expect, it } from 'vitest';
import {
  PURGE_CHUNK_ROWS,
  PURGE_MAX_CHUNKS,
  PURGE_MAX_MS,
  purgeStaleState,
  runAuditPurgeJob,
} from '../src/index.ts';

const NO_OAUTH = { oauthCodes: 0, oauthTokens: 0, oauthConnections: 0, oauthClients: 0 };

async function run(rows: number, clock: () => number = () => 1_000_000_000) {
  let remaining = rows;
  let calls = 0;
  const appended: string[] = [];
  const storage = {
    purgeAudit: async (
      _before: number,
      _audit: unknown,
      options?: { chunk?: number; maxChunks?: number },
    ) => {
      calls++;
      expect(options?.maxChunks).toBe(1);
      const n = Math.min(remaining, options?.chunk ?? 0);
      remaining -= n;
      return n;
    },
    purgeToolUsage: async () => 0,
    purgeChanges: async () => 0,
    tasks: NO_TASKS,
    monitors: { purgeRuns: async () => 0 } as unknown as Storage['monitors'],
    purgeUsage: async () => 0,
    purgeAuthState: async () => ({ sessions: 0, loginTransactions: 0, setupCodes: 0, ...NO_OAUTH }),
    appendAudit: async (row: { name: string; target: string | null; outcome: string }) => {
      appended.push(`${row.name} ${row.outcome} ${row.target}`);
    },
    listSealedPage: async () => [],
    resealCredentials: async () => 0,
  };
  const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
  const report = await runAuditPurgeJob({
    storage: storage as never,
    ring,
    now: clock,
    auditRetentionDays: 30,
  });
  return { report, calls, remaining, appended };
}

/** A task store with nothing to purge. */
const NO_TASKS = { purge: async () => 0 } as unknown as Storage['tasks'];

describe('audit purge job', () => {
  it('also purges the per-tool usage rows, by the retention day', async () => {
    const days: string[] = [];
    const appended: string[] = [];
    const storage = {
      purgeAudit: async () => 0,
      purgeChanges: async () => 0,
      tasks: NO_TASKS,
      monitors: { purgeRuns: async () => 0 } as unknown as Storage['monitors'],
      purgeUsage: async () => 0,
      purgeAuthState: async () => ({ sessions: 0, loginTransactions: 0, setupCodes: 0, ...NO_OAUTH }),
      purgeToolUsage: async (day: string, limit?: number) => {
        days.push(`${day} ${limit}`);
        return 4;
      },
      appendAudit: async (row: { target: string | null }) => {
        appended.push(String(row.target));
      },
    };
    const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const report = await runAuditPurgeJob({
      storage: storage as never,
      ring,
      now: () => Date.UTC(2026, 5, 11, 12),
      auditRetentionDays: 30,
    });
    expect(days).toEqual([`2026-05-12 ${PURGE_CHUNK_ROWS}`]);
    expect(report).toMatchObject({ status: 'ok', didWork: true });
    expect(appended).toEqual(['deleted=0 toolUsageDeleted=4 retentionDays=30']);
  });

  it('also purges the daily usage and the dead sign-in state, within the budget', async () => {
    const seen: string[] = [];
    const appended: string[] = [];
    const storage = {
      purgeAudit: async () => 0,
      purgeToolUsage: async () => 0,
      purgeChanges: async () => 0,
      tasks: NO_TASKS,
      monitors: { purgeRuns: async () => 0 } as unknown as Storage['monitors'],
      purgeUsage: async (day: string, limit?: number) => {
        seen.push(`usage ${day} ${limit}`);
        return 2;
      },
      purgeAuthState: async (now: number, o?: { limit?: number }) => {
        seen.push(`auth ${now} ${o?.limit}`);
        return { sessions: 3, loginTransactions: 4, setupCodes: 1, ...NO_OAUTH };
      },
      appendAudit: async (row: { target: string | null }) => {
        appended.push(String(row.target));
      },
    };
    const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const now = Date.UTC(2026, 5, 11, 12);
    const report = await runAuditPurgeJob({
      storage: storage as never,
      ring,
      now: () => now,
      auditRetentionDays: 30,
    });
    expect(seen).toEqual([`usage 2026-05-12 ${PURGE_CHUNK_ROWS}`, `auth ${now} ${PURGE_CHUNK_ROWS}`]);
    expect(report).toMatchObject({ status: 'ok', didWork: true });
    expect(appended).toEqual([
      'deleted=0 usageDeleted=2 sessionsDeleted=3 loginsDeleted=4 setupCodesDeleted=1 retentionDays=30',
    ]);
  });

  it('keeps deleting chunk by chunk until nothing is left, and is ok', async () => {
    const r = await run(5_500);
    expect(r.report).toMatchObject({ status: 'ok', didWork: true, summary: 'deleted=5500 retentionDays=30' });
    expect(r.calls).toBe(6);
    expect(r.remaining).toBe(0);
  });

  it('keeps purging OAuth state while chunks come back full, within the budget', async () => {
    const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const run = async (tokens: number) => {
      let left = tokens;
      let calls = 0;
      const storage = {
        purgeAudit: async () => 0,
        purgeToolUsage: async () => 0,
        purgeChanges: async () => 0,
        tasks: NO_TASKS,
        monitors: { purgeRuns: async () => 0 } as unknown as Storage['monitors'],
        purgeUsage: async () => 0,
        purgeAuthState: async (_now: number, o?: { limit?: number }) => {
          calls++;
          const n = Math.min(left, o?.limit ?? 0);
          left -= n;
          return { sessions: 0, loginTransactions: 0, setupCodes: 0, ...NO_OAUTH, oauthTokens: n };
        },
        appendAudit: async () => undefined,
      };
      const report = await runAuditPurgeJob({
        storage: storage as never,
        ring,
        now: () => 1,
        auditRetentionDays: 30,
      });
      return { report, calls, left };
    };
    const some = await run(3 * PURGE_CHUNK_ROWS + 10);
    expect(some.calls).toBe(4);
    expect(some.left).toBe(0);
    expect(some.report.status).toBe('ok');
    const lots = await run(100 * PURGE_CHUNK_ROWS);
    expect(lots.calls).toBe(PURGE_MAX_CHUNKS - 1); // one chunk went to the audit rows
    expect(lots.report.status).toBe('partial');
  });

  it('does nothing and writes no row when there is nothing old', async () => {
    const r = await run(0);
    expect(r.report.didWork).toBe(false);
    expect(r.appended).toEqual([]);
  });

  it('stops at the query budget and reports partial while rows remain', async () => {
    expect(PURGE_MAX_CHUNKS * PURGE_CHUNK_ROWS).toBeGreaterThan(10_000);
    expect(PURGE_MAX_CHUNKS).toBeLessThanOrEqual(16); // room for the usage and sign-in state deletes (ADR-0016)
    const r = await run(PURGE_MAX_CHUNKS * PURGE_CHUNK_ROWS + 3_000);
    expect(r.calls).toBe(PURGE_MAX_CHUNKS);
    expect(r.remaining).toBe(3_000);
    expect(r.report.status).toBe('partial');
    expect(r.report.summary).toBe(
      `deleted=${PURGE_MAX_CHUNKS * PURGE_CHUNK_ROWS} more=possible retentionDays=30`,
    );
    expect(r.appended).toEqual([`job.audit-purge partial ${r.report.summary}`]);
  });

  it('stops at the time budget', async () => {
    let t = 1_000_000_000;
    const r = await run(50_000, () => {
      const now = t;
      t += PURGE_MAX_MS / 3; // each look at the clock is a third of the budget later
      return now;
    });
    expect(r.calls).toBeLessThan(PURGE_MAX_CHUNKS);
    expect(r.calls).toBeGreaterThan(0);
    expect(r.report.status).toBe('partial');
  });
});

describe('purgeStaleState (what `serve` runs next to the audit purge)', () => {
  it('deletes usage and dead sign-in state chunk by chunk until nothing is left', async () => {
    let usage = 2_300;
    let sessions = 1_500;
    const days: string[] = [];
    const storage = {
      purgeUsage: async (day: string, limit = 0) => {
        days.push(day);
        const n = Math.min(usage, limit);
        usage -= n;
        return n;
      },
      purgeToolUsage: async () => 0,
      purgeChanges: async () => 0,
      tasks: NO_TASKS,
      monitors: { purgeRuns: async () => 0 } as unknown as Storage['monitors'],
      purgeAuthState: async (_now: number, o?: { limit?: number }) => {
        const n = Math.min(sessions, o?.limit ?? 0);
        sessions -= n;
        return { sessions: n, loginTransactions: 0, setupCodes: 0, ...NO_OAUTH };
      },
    };
    const r = await purgeStaleState(storage, Date.UTC(2026, 5, 11, 12), 30);
    expect(r).toEqual({
      usage: 2_300,
      toolUsage: 0,
      sessions: 1_500,
      loginTransactions: 0,
      setupCodes: 0,
      oauth: 0,
      changes: 0,
      tasks: 0,
    });
    expect(new Set(days)).toEqual(new Set(['2026-05-12']));
    await expect(purgeStaleState(storage, 0, 0)).rejects.toThrow(RangeError);
  });
});
