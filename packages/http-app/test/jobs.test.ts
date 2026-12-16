// SPDX-License-Identifier: Apache-2.0
// The audit purge job's per-run budget (ADR-0016): it loops until the rows are gone or the budget (database queries,
// time) is spent, and says `partial` when rows may remain.
import { KeyRing } from '@livesearch-bridge/auth';
import { describe, expect, it } from 'vitest';
import { PURGE_CHUNK_ROWS, PURGE_MAX_CHUNKS, PURGE_MAX_MS, runAuditPurgeJob } from '../src/index.ts';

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

describe('audit purge job', () => {
  it('also purges the per-tool usage rows, by the retention day', async () => {
    const days: string[] = [];
    const appended: string[] = [];
    const storage = {
      purgeAudit: async () => 0,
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

  it('keeps deleting chunk by chunk until nothing is left, and is ok', async () => {
    const r = await run(5_500);
    expect(r.report).toMatchObject({ status: 'ok', didWork: true, summary: 'deleted=5500 retentionDays=30' });
    expect(r.calls).toBe(6);
    expect(r.remaining).toBe(0);
  });

  it('does nothing and writes no row when there is nothing old', async () => {
    const r = await run(0);
    expect(r.report.didWork).toBe(false);
    expect(r.appended).toEqual([]);
  });

  it('stops at the query budget and reports partial while rows remain', async () => {
    expect(PURGE_MAX_CHUNKS * PURGE_CHUNK_ROWS).toBeGreaterThan(10_000);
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
