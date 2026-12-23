// SPDX-License-Identifier: Apache-2.0
// Per-grant daily quotas and per-person usage (P9-07, ADR-0026).
import { afterEach, describe, expect, it } from 'vitest';
import { utcDay } from '../src/audit.ts';
import { eventually, type Harness, makeHarness, noAudit, text } from './harness.ts';

let h: Harness;
afterEach(() => h.close());

const DAY = 86_400_000;

async function start(options: { quota?: number; workspaceQuota?: number } = {}) {
  h = await makeHarness({ admin: true });
  const token = await h.addUser('u1');
  const other = await h.addUser('u2');
  const owner = await h.addUser('boss', 'owner', 'admin');
  await h.addWorkspace('main', 'u1', { dailyQuota: options.workspaceQuota ?? null });
  await h.storage.createGrant(
    {
      id: 'gr_main_u2',
      workspaceId: 'ws_main',
      userId: 'u2',
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
      createdAt: h.clock.now(),
    },
    noAudit(),
  );
  if (options.quota !== undefined) {
    await h.storage.updateGrant('gr_main_u1', { dailyQuota: options.quota }, noAudit());
  }
  return { token, other, owner };
}

const search = async (token: string, phrase: string) => {
  const client = await h.connect('main', token);
  return (await client.callTool({ name: 'search_products', arguments: { phrase } })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
};
const api = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await h.request(`/admin/v1${path}`, {
    method,
    token,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  return { status: res.status, body: res.status === 204 ? undefined : ((await res.json()) as never) };
};
const today = () => utcDay(h.clock.now());
const usage = () => h.storage.getUsageToday('ws_main', 'u1', today());

describe('a grant quota', () => {
  it('stops one person, leaves the others, and restarts at 00:00 UTC', async () => {
    const { token, other } = await start({ quota: 2 });
    expect((await search(token, 'tent')).isError).toBeFalsy();
    expect((await search(token, 'jacket')).isError).toBeFalsy();
    const upstream = h.fake.requests.length;
    const refused = await search(token, 'boots');
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/^LB_BUDGET_EXHAUSTED: Your daily limit of 2 upstream requests/);
    expect(h.fake.requests.length).toBe(upstream);
    expect(await usage()).toEqual({ workspace: 2, grant: 2 });
    // The other person is not limited by it.
    expect((await search(other, 'boots')).isError).toBeFalsy();
    h.clock.advance(DAY);
    expect((await search(token, 'boots')).isError).toBeFalsy();
  });

  it('does not count against the grant when the workspace quota refuses', async () => {
    const { token, other } = await start({ quota: 10, workspaceQuota: 1 });
    expect((await search(other, 'tent')).isError).toBeFalsy();
    const refused = await search(token, 'jacket');
    expect(text(refused)).toMatch(/The daily limit of 1 upstream requests for workspace "main"/);
    await eventually(async () => ((await h.storage.listGrantUsage(range())).length === 2 ? true : undefined));
    expect(await usage()).toEqual({ workspace: 1, grant: 0 });
  });

  it('is never passed by concurrent calls', async () => {
    const { token } = await start({ quota: 3 });
    const client = await h.connect('main', token);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        client.callTool({ name: 'search_products', arguments: { phrase: `tent ${i}` } }),
      ),
    );
    expect(results.filter((r) => r.isError !== true)).toHaveLength(3);
    expect(await usage()).toEqual({ workspace: 3, grant: 3 });
    expect(h.fake.requests.length).toBe(3);
  });

  it('is not reset by removing the grant and giving it again the same day', async () => {
    const { token, owner } = await start({ quota: 1 });
    expect((await search(token, 'tent')).isError).toBeFalsy();
    expect((await api(owner, 'DELETE', '/grants/gr_main_u1')).status).toBe(204);
    const made = await api(owner, 'POST', '/grants', { workspaceId: 'ws_main', userId: 'u1', dailyQuota: 1 });
    expect(made.status).toBe(201);
    expect((await search(token, 'jacket')).isError).toBe(true);
  });

  it('is counted without a quota too, so one set later the same day includes what was used', async () => {
    const { token } = await start();
    await search(token, 'tent');
    await eventually(async () => ((await usage()).grant === 1 ? true : undefined));
    await h.storage.updateGrant('gr_main_u1', { dailyQuota: 1 }, noAudit());
    expect((await search(token, 'jacket')).isError).toBe(true);
  });

  it('costs one query per attempt with both quotas, as with one', async () => {
    const { token } = await start({ quota: 100, workspaceQuota: 100 });
    const client = await h.connect('main', token);
    await client.callTool({ name: 'search_products', arguments: { phrase: 'warm up' } });
    const count = async (phrase: string) => {
      const before = h.queries();
      await client.callTool({ name: 'search_products', arguments: { phrase } });
      await new Promise((r) => setTimeout(r, 20));
      return h.queries() - before;
    };
    const both = await count('tent');
    await h.storage.updateGrant('gr_main_u1', { dailyQuota: null }, noAudit());
    expect(await count('jacket')).toBe(both);
  });

  it('is shown by whoami', async () => {
    const { token } = await start({ quota: 50 });
    await search(token, 'tent');
    const client = await h.connect('main', token);
    const result = await client.callTool({ name: 'whoami', arguments: { probe: false } });
    expect(result.structuredContent).toMatchObject({
      workspace: { grantDailyQuota: 50, grantUsedToday: 1, dailyQuota: null },
    });
  });
});

const range = () => ({ fromDay: today(), toDay: today() });

describe('usage in the admin API', () => {
  it('shows owners and administrators everyone, with names', async () => {
    const { token, other, owner } = await start();
    await search(token, 'tent');
    await search(other, 'jacket');
    const all = await eventually(async () => {
      const r = await api(owner, 'GET', '/usage/users');
      const items = (r.body as unknown as { items: Array<{ userId: string }> }).items;
      return items.length === 2 ? items : undefined;
    });
    expect(all.map((x) => x.userId).sort()).toEqual(['u1', 'u2']);
    const admin = await h.addUser('adm', 'admin', 'admin');
    expect((await api(admin, 'GET', '/usage/users')).status).toBe(200);
  });

  it('shows a person only their own usage', async () => {
    const { token, other, owner } = await start({ quota: 5 });
    await search(token, 'tent');
    await search(other, 'jacket');
    await search(other, 'boots');
    await eventually(async () => ((await h.storage.listGrantUsage(range())).length === 2 ? true : undefined));
    // `owner` has no grant: nothing of anybody.
    const mine = await api(owner, 'GET', '/me/usage');
    expect(mine.body).toMatchObject({ workspaces: [], items: [] });
    // An MCP token of a member reaches neither route.
    expect((await api(token, 'GET', '/usage/users')).status).toBe(401);
    expect((await api(token, 'GET', '/me/usage')).status).toBe(401);
  });

  it('lets an owner set a grant quota, and an administrator not for somebody who holds writes', async () => {
    const { owner } = await start();
    const admin = await h.addUser('adm', 'admin', 'admin');
    expect((await api(admin, 'PATCH', '/grants/gr_main_u2', { dailyQuota: 9 })).body).toMatchObject({
      dailyQuota: 9,
    });
    await h.addWorkspace('shop', 'u2', { groups: ['core', 'writes'] });
    await h.storage.updateGrant('gr_shop_u2', { groups: ['writes'] }, noAudit());
    expect((await api(admin, 'PATCH', '/grants/gr_main_u2', { dailyQuota: null })).status).toBe(403);
    // Saving the form with the quota unchanged is not a change of it.
    expect((await api(admin, 'PATCH', '/grants/gr_main_u2', { dailyQuota: 9, callBudget: 5 })).status).toBe(
      200,
    );
    // Nor by removing the grant and giving it again.
    expect((await api(admin, 'DELETE', '/grants/gr_main_u2')).status).toBe(403);
    expect((await api(owner, 'PATCH', '/grants/gr_main_u2', { dailyQuota: null })).status).toBe(200);
    expect((await api(admin, 'DELETE', '/grants/gr_main_u2')).status).toBe(204);
    const main = (await h.storage.listWorkspaces()).find((w) => w.name === 'main');
    const give = (dailyQuota: number | null) =>
      api(admin, 'POST', '/grants', { workspaceId: main?.id, userId: 'u2', dailyQuota });
    expect((await give(1)).status).toBe(403);
    expect((await give(null)).status).toBe(201);
  });
});
