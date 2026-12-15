// SPDX-License-Identifier: Apache-2.0
// The scheduled handler after a boot that failed a moment ago (ADR-0016): it retries the boot once, skipping the
// backoff that still holds requests off, instead of skipping the jobs for a whole cron period.
import { createSqlStorage } from '@livesearch-bridge/storage';
import { createD1Driver, type D1DatabaseLike } from '@livesearch-bridge/storage-d1';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorker } from '../src/index.ts';
import { randomKey } from './keys.ts';

let mf: Miniflare;
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      compatibilityDate: '2026-12-01',
      d1Databases: { DB: 'lb-scheduled-retry' },
    }),
  );
  await mf.ready;
}, 60_000);
afterAll(() => mf.dispose());

const allow = { limit: async () => ({ success: true }) };
const DAY = 86_400_000;

describe('scheduled after a failed boot', () => {
  it('retries the boot at once and runs the jobs, while requests keep backing off', async () => {
    const DB = (await mf.getD1Database('DB')) as unknown as D1DatabaseLike;
    const storage = createSqlStorage(createD1Driver(DB));
    await storage.migrate();
    for (const n of [1, 2, 3]) {
      await storage.appendAudit({
        at: Date.now() - 400 * DAY + n,
        requestId: 'seed',
        userId: null,
        tokenId: null,
        workspaceId: null,
        scopes: [],
        action: 'tool',
        name: 'seeded',
        target: null,
        argNames: [],
        upstreamRequests: 0,
        durationMs: 0,
        outcome: 'ok',
        keyFingerprint: null,
      });
    }

    let broken = true;
    const env = {
      get DB() {
        return broken ? undefined : DB;
      },
      RATE_LIMIT_TOKEN: allow,
      RATE_LIMIT_USER: allow,
      RATE_LIMIT_CREDENTIAL: allow,
      AUTH_FAILURES: allow,
      LB_MASTER_KEY: randomKey(),
      LB_AUDIT_RETENTION_DAYS: '30',
    };
    const t = Date.now();
    const worker = createWorker({ now: () => t });
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };

    // A request fails the boot and starts the backoff.
    expect((await worker.fetch(new Request('http://x.test/healthz'), env as never)).status).toBe(503);
    broken = false;
    // Inside the backoff window requests are still refused without a new attempt ...
    expect((await worker.fetch(new Request('http://x.test/healthz'), env as never)).status).toBe(503);
    // ... but the cron run boots again at once and does its work.
    await worker.scheduled({ scheduledTime: t }, env as never, ctx);
    const left = await storage.queryAudit({ limit: 100 });
    expect(left.filter((r) => r.name === 'seeded')).toEqual([]);
    expect(left.some((r) => r.name === 'job.audit-purge' && r.outcome === 'ok')).toBe(true);
    // Booted now, so requests work too.
    expect((await worker.fetch(new Request('http://x.test/healthz'), env as never)).status).toBe(200);
  });
});
