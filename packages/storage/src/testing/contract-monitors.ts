// SPDX-License-Identifier: Apache-2.0
// The monitor part of the storage contract (ADR-0022), run by every adapter.
import { describe, expect, it } from 'vitest';
import type { MonitorRow, MonitorRunRow } from '../monitor-store.ts';
import type { NewAuditRow, Storage, WorkspaceRow } from '../types.ts';
import { StorageConflictError } from '../types.ts';

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

const audit = (name: string): NewAuditRow => ({
  at: T0,
  requestId: `req-${name}`,
  userId: null,
  tokenId: null,
  workspaceId: null,
  scopes: [],
  action: 'admin',
  name,
  target: null,
  argNames: [],
  upstreamRequests: 0,
  durationMs: 1,
  outcome: 'ok',
  keyFingerprint: null,
});

const workspace = (id: string): WorkspaceRow => ({
  id,
  name: `ws-${id}`,
  mode: 'stored',
  groups: ['search'],
  tools: null,
  callBudget: 30,
  dailyQuota: null,
  defaultScope: null,
  memberScopes: false,
  writePolicy: 'off',
  disabledAt: null,
  createdAt: T0,
  updatedAt: T0,
});

const monitor = (id: string, over: Partial<MonitorRow> = {}): MonitorRow => ({
  id,
  workspaceId: 'w1',
  scopeId: 's1',
  scopeName: 'default',
  name: `monitor ${id}`,
  intervalMinutes: 60,
  input: '{}',
  rules: '{}',
  enabled: true,
  pausedReason: null,
  webhookHost: null,
  sealed: null,
  revision: 1,
  inputRevision: 1,
  state: '{}',
  lastStatus: null,
  lastRunAt: null,
  nextRunAt: T0,
  createdBy: null,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const run = (id: string, monitorId: string, at: number): MonitorRunRow => ({
  id,
  monitorId,
  at,
  inputRevision: 1,
  status: 'ok',
  errorCode: null,
  requests: 1,
  result: '{}',
  delivery: null,
});

const MAX = { perWorkspace: 3, total: 4 };

export function monitorsContract(withStorage: (fn: (s: Storage) => Promise<void>) => Promise<void>): void {
  describe('monitors', () => {
    const test = (name: string, fn: (s: Storage) => Promise<void>) =>
      it(name, () =>
        withStorage(async (s) => {
          await s.createWorkspace(workspace('w1'), [], { audit: audit('workspace.create') });
          await s.createWorkspace(workspace('w2'), [], { audit: audit('workspace.create') });
          await fn(s);
        }),
      );
    const add = (s: Storage, row: MonitorRow) => s.monitors.create(row, audit('monitor.create'), MAX);
    const claim = (s: Storage, token: string, seen = T0, now = T0, revision = 1) =>
      s.monitors.claim({
        id: 'm1',
        revision,
        seenNextRunAt: seen,
        nextRunAt: seen + HOUR,
        token,
        leaseUntil: now + 600_000,
        now,
      });
    const finish = (s: Storage, token: string, id: string, at = T0, revision = 1) =>
      s.monitors.finish({
        token,
        revision,
        run: run(id, 'm1', at),
        state: '{"n":1}',
        keepRuns: 3,
      });

    test('stores, lists by workspace and enforces both caps and unique names', async (s) => {
      expect(await add(s, monitor('m1'))).toBe('ok');
      expect(await s.monitors.get('m1')).toEqual(monitor('m1'));
      await expect(add(s, monitor('mx', { name: 'monitor m1' }))).rejects.toBeInstanceOf(
        StorageConflictError,
      );
      expect(await add(s, monitor('m2'))).toBe('ok');
      expect(await add(s, monitor('m3'))).toBe('ok');
      expect(await add(s, monitor('m4'))).toBe('limit');
      expect(await add(s, monitor('m4', { workspaceId: 'w2' }))).toBe('ok');
      expect(await add(s, monitor('m5', { workspaceId: 'w2' }))).toBe('limit');
      expect((await s.monitors.list('w1')).map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
      expect(await s.monitors.list()).toHaveLength(4);
      // A refused create leaves no audit row.
      expect((await s.queryAudit({ name: 'monitor.create', limit: 100 })).length).toBe(4);
    });

    test('changes only at the revision it was read at', async (s) => {
      await add(s, monitor('m1'));
      expect(await s.monitors.update('m1', 1, { enabled: false }, T0 + 1, audit('monitor.update'))).toBe(
        true,
      );
      expect(await s.monitors.update('m1', 1, { enabled: true }, T0 + 2, audit('monitor.update'))).toBe(
        false,
      );
      expect(await s.monitors.get('m1')).toMatchObject({ enabled: false, revision: 2, updatedAt: T0 + 1 });
      expect((await s.queryAudit({ name: 'monitor.update', limit: 10 })).length).toBe(1);
    });

    test('gives a slot to exactly one of many claimers, and recovers a dead run after its lease', async (s) => {
      await add(s, monitor('m1'));
      expect((await s.monitors.due(T0, 10)).map((m) => m.id)).toEqual(['m1']);
      const won = await Promise.all(Array.from({ length: 20 }, (_, i) => claim(s, `t${i}`)));
      expect(won.filter(Boolean)).toHaveLength(1);
      // Leased, and the next slot is an hour away: not due, and not claimable even at its next slot.
      expect(await s.monitors.due(T0 + 1, 10)).toEqual([]);
      expect(await claim(s, 'early', T0 + HOUR, T0 + 1)).toBe(false);
      // The run died: after the lease the next slot is claimable.
      expect((await s.monitors.due(T0 + HOUR, 10)).map((m) => m.id)).toEqual(['m1']);
      expect(await claim(s, 'next', T0 + HOUR, T0 + HOUR)).toBe(true);
    });

    test('stores a run only for the holder of the lease and the same definition', async (s) => {
      await add(s, monitor('m1'));
      await claim(s, 'a');
      expect(await finish(s, 'b', 'r0')).toBe(false);
      expect(await finish(s, 'a', 'r1')).toBe(true);
      expect(await finish(s, 'a', 'r2')).toBe(false);
      expect(await s.monitors.get('m1')).toMatchObject({
        state: '{"n":1}',
        lastStatus: 'ok',
        lastRunAt: T0,
      });
      await claim(s, 'c', T0 + HOUR, T0 + HOUR);
      await s.monitors.update('m1', 1, { name: 'renamed' }, T0, audit('monitor.update'));
      expect(await finish(s, 'c', 'r3', T0 + HOUR)).toBe(false);
      expect((await s.monitors.runs('m1', 10)).map((r) => r.id)).toEqual(['r1']);
      // The refused finish released the lease, and the monitor is due again instead of an interval later.
      expect((await s.monitors.due(T0 + HOUR, 10)).map((m) => m.id)).toEqual(['m1']);
      // Whoever read it before the change cannot claim it.
      expect(await claim(s, 'd', T0 + HOUR, T0 + HOUR, 1)).toBe(false);
      expect(await claim(s, 'd', T0 + HOUR, T0 + HOUR, 2)).toBe(true);
    });

    test('gives a slot back to the holder of the lease only', async (s) => {
      await add(s, monitor('m1'));
      await claim(s, 'a');
      await s.monitors.release('m1', 'b', T0);
      expect(await s.monitors.due(T0, 10)).toEqual([]);
      await s.monitors.release('m1', 'a', T0);
      expect((await s.monitors.due(T0, 10)).map((m) => m.id)).toEqual(['m1']);
      expect(await s.monitors.runs('m1', 10)).toEqual([]);
    });

    test('pauses without storing a run, and a paused monitor is never due', async (s) => {
      await add(s, monitor('m1'));
      await claim(s, 'a');
      expect(
        await s.monitors.finish({
          token: 'a',
          revision: 1,
          run: run('r1', 'm1', T0),
          state: '{}',
          pausedReason: 'scope-removed',
          keepRuns: 3,
        }),
      ).toBe(true);
      expect((await s.monitors.get('m1'))?.pausedReason).toBe('scope-removed');
      expect(await s.monitors.runs('m1', 10)).toEqual([]);
      expect(await s.monitors.due(T0 + 2 * HOUR, 10)).toEqual([]);
    });

    const notice = (id: string, nextAt = T0 + 300) => ({
      id,
      monitorId: 'm1',
      inputRevision: 1,
      body: '{}',
      createdAt: T0,
      nextAt,
      attempts: 0,
    });
    const finishWith = (s: Storage, token: string, id: string, pausedReason?: string) =>
      s.monitors.finish({
        token,
        revision: 1,
        run: run(id, 'm1', T0),
        state: '{"p":1}',
        keepRuns: 3,
        notice: notice(id),
        ...(pausedReason === undefined ? {} : { pausedReason }),
      });

    test('stores a notification with its run or pause, and only then', async (s) => {
      await add(s, monitor('m1'));
      await claim(s, 'a');
      expect(await finishWith(s, 'b', 'r0')).toBe(false);
      expect(await s.monitors.dueNotices(T0 + HOUR, 10)).toEqual([]);
      expect(await finishWith(s, 'a', 'r1')).toBe(true);
      expect(await s.monitors.dueNotices(T0, 10)).toEqual([]);
      expect(await s.monitors.dueNotices(T0 + 300, 10)).toEqual([notice('r1')]);
      await claim(s, 'c', T0 + HOUR, T0 + HOUR);
      expect(await finishWith(s, 'c', 'p1', 'scope-removed')).toBe(true);
      expect((await s.monitors.get('m1'))?.state).toBe('{"p":1}');
      expect((await s.monitors.dueNotices(T0 + 300, 10)).map((n) => n.id)).toEqual(['p1', 'r1']);
      expect((await s.monitors.dueNotices(T0 + 300, 1)).map((n) => n.id)).toEqual(['p1']);
    });

    test('gives a notification to one sender, and keeps it until it ends', async (s) => {
      await add(s, monitor('m1'));
      await claim(s, 'a');
      await finishWith(s, 'a', 'r1');
      const won = await Promise.all(
        Array.from({ length: 10 }, () => s.monitors.claimNotice('r1', T0 + 300, T0 + 900)),
      );
      expect(won.filter(Boolean)).toHaveLength(1);
      await s.monitors.retryNotice('r1', T0 + 1000, 3, '{"status":"pending"}');
      expect(await s.monitors.dueNotices(T0 + 999, 10)).toEqual([]);
      expect(await s.monitors.dueNotices(T0 + 1000, 10)).toMatchObject([{ id: 'r1', attempts: 3 }]);
      expect((await s.monitors.runs('m1', 1))[0]?.delivery).toBe('{"status":"pending"}');
      await s.monitors.endNotice('r1', '{"status":"delivered"}');
      expect(await s.monitors.dueNotices(T0 + HOUR, 10)).toEqual([]);
      expect((await s.monitors.runs('m1', 1))[0]?.delivery).toBe('{"status":"delivered"}');
    });

    test('drops the notifications of a monitor that is deleted or moved', async (s) => {
      await add(s, monitor('m1'));
      await claim(s, 'a');
      await finishWith(s, 'a', 'r1');
      await s.monitors.update('m1', 1, { scopeId: 'elsewhere' }, T0 + 1, audit('monitor.update'));
      expect(await s.monitors.dueNotices(T0 + HOUR, 10)).toEqual([]);
      await add(s, monitor('m2'));
      await s.monitors.claim({
        id: 'm2',
        revision: 1,
        seenNextRunAt: T0,
        nextRunAt: T0 + HOUR,
        token: 'x',
        leaseUntil: T0 + 1000,
        now: T0,
      });
      await s.monitors.finish({
        token: 'x',
        revision: 1,
        run: run('r2', 'm2', T0),
        state: '{}',
        keepRuns: 3,
        notice: { ...notice('r2'), monitorId: 'm2' },
      });
      expect(await s.monitors.dueNotices(T0 + HOUR, 10)).toHaveLength(1);
      expect(await s.monitors.delete('m2', audit('monitor.delete'))).toBe(true);
      expect(await s.monitors.dueNotices(T0 + HOUR, 10)).toEqual([]);
    });

    test('forgets the history when the monitor moves to another scope, and only then', async (s) => {
      await add(s, monitor('m1'));
      await claim(s, 'a');
      await finish(s, 'a', 'r1');
      const same = (await s.monitors.get('m1'))?.scopeId as string;
      const move = (revision: number, scopeId: string) =>
        s.monitors.update('m1', revision, { scopeId }, T0 + 1, audit('monitor.update'));
      expect(await move(1, same)).toBe(true);
      // Refused for its old revision: nothing is deleted.
      expect(await move(1, 'elsewhere')).toBe(false);
      expect(await s.monitors.runs('m1', 10)).toHaveLength(1);
      expect(await move(2, 'elsewhere')).toBe(true);
      expect(await s.monitors.runs('m1', 10)).toEqual([]);
    });

    test('keeps a bounded history, purges old runs and goes with its workspace', async (s) => {
      await add(s, monitor('m1'));
      for (let i = 0; i < 5; i++) {
        const at = T0 + i * HOUR;
        await claim(s, `t${i}`, at, at);
        await finish(s, `t${i}`, `r${i}`, at);
      }
      expect((await s.monitors.runs('m1', 10)).map((r) => r.id)).toEqual(['r4', 'r3', 'r2']);
      expect(await s.monitors.purgeRuns(T0 + 4 * HOUR, 1)).toBe(1);
      expect(await s.monitors.purgeRuns(T0 + 4 * HOUR, 10)).toBe(1);
      await s.deleteWorkspace('w1', { audit: audit('workspace.delete') });
      expect(await s.monitors.get('m1')).toBeUndefined();
      expect(await s.monitors.runs('m1', 10)).toEqual([]);
    });

    test('lists and re-seals the webhook secret for key rotation', async (s) => {
      await add(s, monitor('m1', { sealed: 'v1.k1.n.c', webhookHost: 'hooks.example.com' }));
      await add(s, monitor('m2'));
      expect(await s.listSealedPage(null, 10)).toEqual([
        { id: 'm1', kind: 'monitor-webhook', sealed: 'v1.k1.n.c' },
      ]);
      expect(await s.resealCredentials([{ id: 'm1', previous: 'v1.k1.n.c', sealed: 'v1.k2.n.c' }])).toBe(1);
      expect((await s.monitors.get('m1'))?.sealed).toBe('v1.k2.n.c');
    });
  });
}
