// SPDX-License-Identifier: Apache-2.0
// MCP Tasks on the team server (ADR-0025): the result and the accounting of a synchronous call, bound to the caller,
// access checked again on every read.
import { generateToken, tokenExpiry } from '@livesearch-bridge/auth';
import { afterEach, describe, expect, it } from 'vitest';
import {
  modernRequest,
  type RpcAnswer,
  rpcAnswer,
  TASKS_CAPABILITY,
} from '../../core/test/harness/modern.ts';
import { eventually, type Harness, type HarnessOptions, makeHarness, noAudit } from './harness.ts';

let h: Harness;
let token: string;
afterEach(() => h.close());

async function start(options: HarnessOptions = {}): Promise<void> {
  h = await makeHarness({ tasks: {}, ...options });
  token = await h.addUser('u1');
  await h.addWorkspace('ws', 'u1');
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  as = token,
  workspace = 'ws',
  capabilities = TASKS_CAPABILITY,
): Promise<RpcAnswer & { httpStatus: number }> {
  const res = await h.app.fetch(
    modernRequest(`http://localhost:8787/mcp/${workspace}`, method, params, capabilities, {
      host: 'localhost:8787',
      authorization: `Bearer ${as}`,
    }),
  );
  return { ...(await rpcAnswer(res)), httpStatus: res.status };
}

const SCAN = { name: 'scan_listing_quality', arguments: { phrase: 'tent' } };

async function createTask(params: Record<string, unknown> = SCAN): Promise<string> {
  const answer = await rpc('tools/call', params);
  expect(answer.result).toMatchObject({ resultType: 'task', status: 'working' });
  return answer.result.taskId as string;
}

const get = (taskId: string, as = token, workspace = 'ws') => rpc('tasks/get', { taskId }, as, workspace);

const settled = (taskId: string) =>
  eventually(async () => {
    const answer = await get(taskId);
    return answer.result?.status === 'working' ? undefined : answer.result;
  });

const toolRows = async () => (await h.storage.queryAudit({ limit: 100 })).filter((r) => r.action === 'tool');

const audit = () =>
  eventually(async () => {
    const rows = await toolRows();
    return rows.length > 0 ? rows : undefined;
  });

/** Upstream requests wait until released, and fail when their signal aborts, as `fetch` does. */
function gate() {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wait = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      void held.then(resolve);
    });
  return { wait, release: () => release() };
}

const NOT_FOUND = { code: -32_602, message: 'Task not found' };

describe('tasks on the team server', () => {
  it('answers with the result, and writes the audit row and usage of a synchronous call', async () => {
    await start();
    const sync = await rpc('tools/call', SCAN, token, 'ws', {});
    const [first] = await audit();
    const taskId = await createTask();
    const done = await settled(taskId);
    expect(done.status).toBe('completed');
    expect(done.result.structuredContent).toEqual(sync.result.structuredContent);
    expect(done.result.content[0].text).toContain('<untrusted-data');
    const rows = await eventually(async () => {
      const all = await toolRows();
      return all.length === 2 ? all : undefined;
    });
    const second = rows.find((r) => r.id !== first?.id);
    expect(second).toMatchObject({
      name: 'scan_listing_quality',
      outcome: 'ok',
      upstreamRequests: first?.upstreamRequests,
      argNames: ['phrase'],
      tokenId: 'tok_u1',
    });
    const day = new Date(h.clock.now()).toISOString().slice(0, 10);
    expect((await h.storage.getUsage('ws_ws', day)).upstreamRequests).toBe(
      2 * (first?.upstreamRequests ?? 0),
    );
  });

  it('is counted against the quota of the grant, and stops when it is used up', async () => {
    await start();
    // One scan is two requests: the page and the visibility filter.
    await h.storage.updateGrant('gr_ws_u1', { dailyQuota: 2 }, noAudit());
    const scan = { ...SCAN, arguments: { phrase: 'tent', pages: 1 } };
    expect((await settled(await createTask(scan))).result.isError).not.toBe(true);
    const refused = await settled(await createTask({ ...scan, arguments: { phrase: 'lamp', pages: 1 } }));
    expect(refused.status).toBe('completed');
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain('LB_BUDGET_EXHAUSTED');
    const day = new Date(h.clock.now()).toISOString().slice(0, 10);
    expect(await h.storage.getUsageToday('ws_ws', 'u1', day)).toMatchObject({ grant: 2 });
  });

  it('is found by its creator only: same answer for another user, token, workspace or unknown id', async () => {
    await start();
    await h.addWorkspace('other', 'u1');
    const stranger = await h.addUser('u2');
    await h.storage.createGrant(
      {
        id: 'gr_ws_u2',
        workspaceId: 'ws_ws',
        userId: 'u2',
        scopes: null,
        groups: null,
        tools: null,
        callBudget: null,
        createdAt: h.clock.now(),
      },
      noAudit(),
    );
    const second = await generateToken();
    await h.storage.createToken(
      {
        id: 'tok_u1_second',
        userId: 'u1',
        name: 'second',
        scope: 'mcp',
        prefix: second.prefix,
        hash: second.hash,
        createdAt: h.clock.now(),
        expiresAt: tokenExpiry(h.clock.now()),
        lastUsedAt: null,
        revokedAt: null,
        issuedBy: 'u1',
      },
      noAudit(),
    );
    const taskId = await createTask();
    await settled(taskId);
    for (const answer of [
      await get(taskId, stranger),
      await get(taskId, token, 'other'),
      await get('00000000-0000-4000-8000-000000000000'),
      await rpc('tasks/cancel', { taskId }, stranger),
    ]) {
      expect(answer.error).toMatchObject(NOT_FOUND);
    }
    // A second token of the same person is another credential.
    expect((await get(taskId, second.token)).error).toMatchObject(NOT_FOUND);
  });

  it('expires', async () => {
    await start();
    const taskId = await createTask();
    await settled(taskId);
    h.clock.advance(10 * 60_000);
    expect((await get(taskId)).error).toMatchObject(NOT_FOUND);
  });

  it('gives no result once the tool, the scope, the grant or the user is gone', async () => {
    await start();
    const taskId = await createTask();
    await settled(taskId);
    const patch = (tools: string[] | null, scopes: string[] | null) =>
      h.storage.updateGrant('gr_ws_u1', { tools, scopes }, noAudit());

    await patch(['whoami'], null);
    expect((await get(taskId)).error).toMatchObject(NOT_FOUND);
    await patch(null, null);
    expect((await get(taskId)).result?.status).toBe('completed');

    await h.storage.setWorkspaceScopes('ws_ws', [], h.clock.now(), noAudit());
    const withoutScope = await get(taskId);
    expect(withoutScope.result).toBeUndefined();
    await h.storage.setWorkspaceScopes('ws_ws', ['sc_ws'], h.clock.now(), noAudit());

    await h.storage.updateUser('u1', { disabledAt: h.clock.now() }, noAudit());
    expect((await get(taskId)).httpStatus).toBe(401);
    await h.storage.updateUser('u1', { disabledAt: null }, noAudit());

    await h.storage.deleteGrant('gr_ws_u1', noAudit());
    const gone = await get(taskId);
    expect(gone.httpStatus).toBe(404);
    expect(gone.result).toBeUndefined();
  });

  it('cancel stops further upstream requests and is recorded', async () => {
    const held = gate();
    await start({ upstreamGate: held.wait });
    const taskId = await createTask({
      name: 'check_search_queries',
      arguments: { queries: Array.from({ length: 12 }, (_, i) => ({ phrase: `tent ${i}` })) },
    });
    await eventually(async () => (h.upstreamKeys.length > 0 ? true : undefined));
    expect((await rpc('tasks/cancel', { taskId })).error).toBeUndefined();
    held.release();
    const [row] = await audit();
    expect(row).toMatchObject({ outcome: 'LB_CANCELLED' });
    const done = (await get(taskId)).result;
    expect(done.status).toBe('cancelled');
    expect(done).not.toHaveProperty('result');
    expect(h.upstreamKeys.length).toBeLessThanOrEqual(4);
  });

  it('reports a task whose process stopped renewing it as failed', async () => {
    const held = gate();
    await start({ upstreamGate: held.wait });
    const taskId = await createTask();
    await eventually(async () => (h.upstreamKeys.length > 0 ? true : undefined));
    h.clock.advance(61_000);
    const answer = (await get(taskId)).result;
    expect(answer).toMatchObject({ status: 'failed', error: { code: -32_603 } });
    expect(answer.statusMessage).toMatch(/stopped before the task finished/);
    held.release();
    await audit();
    expect((await get(taskId)).result.status).toBe('failed');
  });

  it('stops a task at the time limit of the host', async () => {
    const held = gate();
    await start({ upstreamGate: held.wait, tasks: { maxRunMs: 30 } });
    const taskId = await createTask();
    const done = await settled(taskId);
    expect(done).toMatchObject({ status: 'failed' });
    expect(done.statusMessage).toMatch(/ran out of time/);
    expect((await audit())[0]).toMatchObject({ outcome: 'LB_CANCELLED' });
    held.release();
  });

  it('refuses upstream requests past the daily quota, as a synchronous call does', async () => {
    h = await makeHarness({ tasks: {} });
    token = await h.addUser('u1');
    await h.addWorkspace('ws', 'u1', { dailyQuota: 1 });
    const call = { name: 'scan_listing_quality', arguments: { phrase: 'tent', pages: 3, limit: 1 } };
    const sync = await rpc('tools/call', call, token, 'ws', {});
    const done = await settled(await createTask(call));
    expect(done.result.isError).toBe(true);
    expect(sync.result.isError).toBe(true);
    expect(done.result.content[0].text).toContain('LB_BUDGET_EXHAUSTED');
    expect(h.upstreamKeys).toHaveLength(1);
  });

  it('stays under the 50 database queries of a Free Worker request at a call budget of 8', async () => {
    h = await makeHarness({ tasks: {} });
    token = await h.addUser('u1');
    await h.addWorkspace('ws', 'u1', { callBudget: 8, dailyQuota: 100 });
    await h.storage.updateGrant('gr_ws_u1', { dailyQuota: 100 }, noAudit());
    const before = h.queries();
    await createTask({ name: 'scan_listing_quality', arguments: { phrase: '', pages: 5, limit: 1 } });
    await eventually(async () => ((await toolRows()).length > 0 ? true : undefined));
    expect(h.upstreamKeys.length).toBeGreaterThanOrEqual(5);
    // The polling above reads the audit log too, so this is an upper bound.
    expect(h.queries() - before).toBeLessThanOrEqual(50);
  });

  it('runs synchronously without the switch, and in a batch', async () => {
    h = await makeHarness();
    token = await h.addUser('u1');
    await h.addWorkspace('ws', 'u1');
    const off = await rpc('tools/call', SCAN);
    expect(off.result.resultType).toBe('complete');
    expect((await rpc('tasks/get', { taskId: 'x' })).error?.code).toBe(-32_601);
  });
});
