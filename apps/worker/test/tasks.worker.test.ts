// SPDX-License-Identifier: Apache-2.0
// MCP Tasks in the built Worker (ADR-0025): the work really goes on in `waitUntil` after the answer, on D1, and is read
// back by a later request.
import { afterAll, describe, expect, it } from 'vitest';
import { modernRpc, TASKS_CAPABILITY, UI_CAPABILITY } from '../../../packages/core/test/harness/modern.ts';
import { seeders } from '../../../packages/http-app/test/common.ts';
import { removeBundle, startWorker, type WorkerHarness } from './harness.ts';

afterAll(removeBundle);

async function run(vars: Record<string, string>, body: (w: WorkerHarness, token: string) => Promise<void>) {
  const w = await startWorker(vars);
  try {
    await w.storage.migrate();
    const seed = seeders(w.storage, w.ring, { now: () => Date.now() });
    const token = await seed.addUser('u1');
    await seed.addWorkspace('ws', 'u1', { callBudget: 8 });
    await body(w, token);
  } finally {
    await w.close();
  }
}

const client = (w: WorkerHarness, token: string) =>
  modernRpc(async (request) =>
    w.request('/mcp/ws', { method: 'POST', headers: request.headers, body: await request.text(), token }),
  );

const SCAN = { name: 'scan_listing_quality', arguments: { phrase: 'tent' } };

describe('worker tasks', () => {
  it('finishes after the answer, with the Free call budget', async () => {
    await run({}, async (w, token) => {
      const rpc = client(w, token);
      const created = await rpc('tools/call', SCAN, TASKS_CAPABILITY);
      expect(created.result).toMatchObject({ resultType: 'task', status: 'working' });
      const taskId = created.result.taskId as string;
      let done: { status?: string; result?: { content: Array<{ text: string }> } } = {};
      await expect
        .poll(
          async () => {
            done = (await rpc('tasks/get', { taskId }, TASKS_CAPABILITY)).result;
            return done.status;
          },
          { timeout: 10_000 },
        )
        .toBe('completed');
      expect(done.result?.content[0]?.text).toContain('<untrusted-data');
      await expect
        .poll(async () => (await w.storage.queryAudit({ limit: 10 })).filter((r) => r.action === 'tool'))
        .toEqual([expect.objectContaining({ name: 'scan_listing_quality', outcome: 'ok' })]);
      const listed = await rpc('tools/list', {}, UI_CAPABILITY);
      expect(JSON.stringify(listed.result)).toContain('ui://livesearch-bridge/results.html');
    });
  });

  it('is off with LB_TASKS=off, and the view with LB_APPS=off', async () => {
    await run({ LB_TASKS: 'off', LB_APPS: 'off' }, async (w, token) => {
      const rpc = client(w, token);
      expect((await rpc('tools/call', SCAN, TASKS_CAPABILITY)).result.resultType).toBe('complete');
      const listed = await rpc('tools/list', {}, UI_CAPABILITY);
      expect(JSON.stringify(listed.result)).not.toContain('ui://');
    });
  });
});
