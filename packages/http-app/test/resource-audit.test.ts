// SPDX-License-Identifier: Apache-2.0
// Resource reads in the audit log and the usage counters (P10-10).
import { afterEach, describe, expect, it } from 'vitest';
import { utcDay } from '../src/audit.ts';
import { type Harness, makeHarness } from './harness.ts';

let h: Harness;
afterEach(() => h.close());

const ATTRIBUTES = 'livesearch://scopes/scope-main/attributes';

async function start(dailyQuota: number | null = null) {
  h = await makeHarness();
  const token = await h.addUser('u1');
  await h.addWorkspace('main', 'u1', { dailyQuota });
  const client = await h.connect('main', token);
  const reads = async () =>
    (await h.storage.queryAudit({ action: 'tool', limit: 50 })).filter((r) => r.name.startsWith('resource.'));
  const usage = () => h.storage.getUsageToday('ws_main', 'u1', utcDay(h.clock.now()));
  return { client, reads, usage };
}

describe('resource reads', () => {
  it('write one audit row each and count in usage', async () => {
    const { client, reads, usage } = await start();
    await client.readResource({ uri: ATTRIBUTES });
    expect(await reads()).toMatchObject([
      {
        name: 'resource.scope-attributes',
        userId: 'u1',
        workspaceId: 'ws_main',
        scopes: ['scope-main'],
        target: null,
        argNames: [],
        upstreamRequests: 1,
        outcome: 'ok',
      },
    ]);
    expect(await usage()).toEqual({ workspace: 1, grant: 1 });
    await client.readResource({ uri: 'livesearch://scopes/scope-main/categories' });
    await client.readResource({ uri: 'livesearch://scopes' });
    expect((await reads()).map((r) => r.name).sort()).toEqual([
      'resource.scope-attributes',
      'resource.scope-categories',
      'resource.scopes',
    ]);
    expect(await usage()).toEqual({ workspace: 2, grant: 2 });
    // Static reference text is the same for everybody: nothing to record.
    await client.readResource({ uri: 'livesearch://reference/sort' });
    expect(await reads()).toHaveLength(3);
  });

  it('are counted once when a quota already counted the attempt, and recorded when it refuses', async () => {
    const { client, reads, usage } = await start(1);
    await client.readResource({ uri: ATTRIBUTES });
    expect((await usage()).workspace).toBe(1);
    await expect(client.readResource({ uri: 'livesearch://scopes/scope-main/categories' })).rejects.toThrow();
    expect((await usage()).workspace).toBe(1);
    expect((await reads()).find((r) => r.name === 'resource.scope-categories')).toMatchObject({
      outcome: 'LB_BUDGET_EXHAUSTED',
      upstreamRequests: 0,
    });
  });

  it('never record what the caller wrote in the URI', async () => {
    const { client, reads } = await start();
    await expect(
      client.readResource({ uri: 'livesearch://scopes/secret-text/attributes' }),
    ).rejects.toThrow();
    const [row] = await reads();
    expect(row).toMatchObject({ name: 'resource.scope-attributes', outcome: 'LB_SCOPE_UNKNOWN' });
    expect(JSON.stringify(row)).not.toContain('secret-text');
  });
});
