// SPDX-License-Identifier: Apache-2.0
// The cron handler (P4-07) in Miniflare: the platform's own scheduled event runs the audit purge and the master-key
// re-seal on D1, each bounded, each leaving one audit row when it did something or failed.
import { KeyRing, open, parseMasterKeys, seal } from '@livesearch-bridge/auth';
import type { AuditRow } from '@livesearch-bridge/storage';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { randomKey, removeBundle, startWorker, type WorkerHarness } from './harness.ts';

afterAll(removeBundle);

// Real workerd work: the re-seal test alone takes about 14 s, so the whole file gets generous timeouts.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const DAY = 86_400_000;
const noAudit = () => ({
  audit: {
    at: 0,
    requestId: 'seed',
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin' as const,
    name: 'seed',
    target: null,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: 'ok',
    keyFingerprint: null,
  },
});

const ringOf = (...keys: string[]) => KeyRing.fromKeys(keys.flatMap((k) => [...parseMasterKeys(k)]));
const jobRows = async (w: WorkerHarness): Promise<AuditRow[]> =>
  (await w.storage.queryAudit({ action: 'admin', limit: 1000 })).filter((r) => r.name.startsWith('job.'));

/** Inserts `n` audit rows `ageDays` old with one statement (a recursive sequence), named `seeded`. */
async function seedAudit(w: WorkerHarness, n: number, ageDays: number): Promise<void> {
  const db = await w.mf.getD1Database('DB');
  const at = Date.now() - ageDays * DAY;
  await db
    .prepare(
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       INSERT INTO audit (at, request_id, scopes, action, name, arg_names, upstream_requests, duration_ms, outcome)
       SELECT ? + n, 'seed', '[]', 'tool', 'seeded', '[]', 0, 0, 'ok' FROM seq`,
    )
    .bind(n, at)
    .run();
}

const countSeeded = async (w: WorkerHarness): Promise<number> => {
  const db = await w.mf.getD1Database('DB');
  const r = await db.prepare("SELECT COUNT(*) AS n FROM audit WHERE name = 'seeded'").first<{ n: number }>();
  return r?.n ?? 0;
};

describe('scheduled: nothing to do', () => {
  it('runs, changes nothing and writes no audit row', async () => {
    const w = await startWorker({ LB_AUDIT_RETENTION_DAYS: '30' });
    try {
      await w.storage.migrate();
      await seedAudit(w, 20, 1); // inside the retention
      expect((await w.scheduled()).outcome).toBe('ok');
      expect((await w.scheduled()).outcome).toBe('ok');
      expect(await countSeeded(w)).toBe(20);
      expect(await jobRows(w)).toEqual([]);
    } finally {
      await w.close();
    }
  });
});

describe('scheduled: audit purge', () => {
  it('deletes at most 16 batches of 1000 per run and says so in its audit row', async () => {
    const w = await startWorker({ LB_AUDIT_RETENTION_DAYS: '30' });
    try {
      await w.storage.migrate();
      await seedAudit(w, 16_500, 100); // past the retention
      await seedAudit(w, 7, 1); // inside it
      expect(await countSeeded(w)).toBe(16_507);

      await w.scheduled();
      expect(await countSeeded(w)).toBe(507); // 16 000 deleted, 500 old ones remain, 7 new
      let rows = await jobRows(w);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: 'admin',
        name: 'job.audit-purge',
        userId: null,
        tokenId: null,
        workspaceId: null,
        outcome: 'partial',
      });
      expect(rows[0]?.target).toBe('deleted=16000 more=possible retentionDays=30');

      await w.scheduled();
      expect(await countSeeded(w)).toBe(7);
      rows = (await jobRows(w)).filter((r) => r.name === 'job.audit-purge');
      expect(rows.map((r) => `${r.outcome} ${r.target}`).sort()).toEqual([
        'ok deleted=500 retentionDays=30',
        'partial deleted=16000 more=possible retentionDays=30',
      ]);

      // Nothing left to delete: no further row.
      await w.scheduled();
      expect(await jobRows(w)).toHaveLength(2);
    } finally {
      await w.close();
    }
  }, 120_000);
});

describe('scheduled: master-key re-seal', () => {
  it('re-seals at most 100 records per run across two master keys, over several runs', async () => {
    const oldKey = randomKey();
    const newKey = randomKey();
    // The new key first (it seals), the old one after it (it still opens what is stored).
    const w = await startWorker({ LB_MASTER_KEY: `${newKey},${oldKey}` });
    try {
      await w.storage.migrate();
      const oldRing = await ringOf(oldKey);
      const newOnly = await ringOf(newKey);
      const total = 250;
      const secrets = new Map<string, string>();
      for (let i = 0; i < total; i++) {
        const id = `cr-${String(i).padStart(3, '0')}`;
        const secret = `lb-test-key-${crypto.randomUUID()}`;
        secrets.set(id, secret);
        await w.storage.createCredential(
          {
            id,
            name: id,
            kind: 'storefront-key',
            sealed: await seal(oldRing, 'storefront-key', id, secret),
            hint: `…${secret.slice(-4)}`,
            status: 'unknown',
            statusCode: null,
            checkedAt: null,
            createdAt: 1,
            updatedAt: 1,
          },
          noAudit(),
        );
      }
      const underNew = async (): Promise<number> => {
        let n = 0;
        for (const row of await w.storage.listSealedPage(null, 1000)) {
          try {
            await open(newOnly, 'storefront-key', row.id, row.sealed);
            n++;
          } catch {
            // still sealed under the old key
          }
        }
        return n;
      };

      expect(await underNew()).toBe(0);
      await w.scheduled();
      expect(await underNew()).toBe(100);
      await w.scheduled();
      expect(await underNew()).toBe(200);
      await w.scheduled();
      expect(await underNew()).toBe(250);
      // Done: another run changes nothing and writes nothing.
      await w.scheduled();
      expect(await underNew()).toBe(250);

      const rows = (await jobRows(w)).filter((r) => r.name === 'job.rotate-keys').reverse();
      expect(rows.map((r) => r.target)).toEqual([
        'resealed=100 conflicts=0 failed=0 remaining=150',
        'resealed=100 conflicts=0 failed=0 remaining=50',
        'resealed=50 conflicts=0 failed=0 remaining=0',
      ]);
      expect(rows.every((r) => r.outcome === 'ok' && r.userId === null && r.action === 'admin')).toBe(true);

      // The values survived the move, and nothing about them is in the audit log or the Worker's log.
      for (const [id, secret] of secrets) {
        const row = (await w.storage.listSealedPage(null, 1000)).find((r) => r.id === id);
        expect((await open(newOnly, 'storefront-key', id, row?.sealed as string)).reveal()).toBe(secret);
      }
      const dump = JSON.stringify(await w.storage.queryAudit({ limit: 1000 })) + w.logLines.join('\n');
      for (const secret of secrets.values()) expect(dump).not.toContain(secret);
    } finally {
      await w.close();
    }
  }, 180_000);

  it('records a record it cannot open as a partial run, and leaves it alone', async () => {
    const w = await startWorker();
    try {
      await w.storage.migrate();
      await w.storage.createCredential(
        {
          id: 'cr-junk',
          name: 'cr-junk',
          kind: 'storefront-key',
          sealed: 'not-sealed',
          hint: '…0000',
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        noAudit(),
      );
      await w.scheduled();
      const rows = (await jobRows(w)).filter((r) => r.name === 'job.rotate-keys');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outcome: 'partial',
        target: 'resealed=0 conflicts=0 failed=1 remaining=1',
      });
      expect((await w.storage.listSealedPage(null, 10))[0]?.sealed).toBe('not-sealed');
    } finally {
      await w.close();
    }
  });
});

describe('scheduled: a Worker that cannot boot runs no job', () => {
  it('purges and re-seals nothing, logs the failure and audits both jobs as errors', async () => {
    const secretKey = randomKey();
    const otherKey = randomKey();
    // The database holds a value sealed under a key this deployment does not have: boot refuses to serve.
    const w = await startWorker({ LB_MASTER_KEY: otherKey, LB_AUDIT_RETENTION_DAYS: '30' });
    try {
      await w.storage.migrate();
      const id = 'cr-orphan';
      const sealed = await seal(await ringOf(secretKey), 'storefront-key', id, 'lb-test-key-orphan');
      await w.storage.createCredential(
        {
          id,
          name: id,
          kind: 'storefront-key',
          sealed,
          hint: '…0000',
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        noAudit(),
      );
      await seedAudit(w, 50, 100);
      expect((await w.scheduled()).outcome).toBe('ok');
      expect(await countSeeded(w)).toBe(50); // not purged
      expect((await w.storage.listSealedPage(null, 10))[0]?.sealed).toBe(sealed); // not re-sealed
      const rows = await jobRows(w);
      expect(rows.map((r) => [r.name, r.outcome, r.target]).sort()).toEqual([
        ['job.audit-purge', 'error', 'failed=boot'],
        ['job.rotate-keys', 'error', 'failed=boot'],
      ]);
      expect(w.logLines.join('\n')).toContain('boot failed');
    } finally {
      await w.close();
    }
  });
});
