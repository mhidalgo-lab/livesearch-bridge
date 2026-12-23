// SPDX-License-Identifier: Apache-2.0
// The `tasks` part of the storage contract (ADR-0025): caps, compare-and-swap endings, leases and purge.
import { describe, expect, it } from 'vitest';
import type { Storage, TaskRow } from '../types.ts';

const T0 = Date.UTC(2026, 0, 1);
const LIMITS = { maxRunning: 2, maxKept: 3 };

const row = (id: string, over: Partial<TaskRow> = {}): TaskRow => ({
  id,
  userId: 'u1',
  workspaceId: 'w1',
  principal: 'p1',
  tool: 'scan_listing_quality',
  scopes: '["default:x"]',
  status: 'working',
  progress: 0,
  result: null,
  message: null,
  createdAt: T0,
  updatedAt: T0,
  leaseUntil: T0 + 60_000,
  expiresAt: T0 + 600_000,
  ...over,
});

export function tasksContract(withStorage: (body: (s: Storage) => Promise<void>) => Promise<void>): void {
  const test = (title: string, body: (s: Storage) => Promise<void>): void => {
    it(title, () =>
      withStorage(async (s) => {
        const at = { at: T0, requestId: 'r', userId: null, tokenId: null, workspaceId: null };
        const audit = {
          audit: {
            ...at,
            scopes: [],
            action: 'admin' as const,
            name: 'test',
            target: null,
            argNames: [],
            upstreamRequests: 0,
            durationMs: 0,
            outcome: 'ok',
            keyFingerprint: null,
          },
        };
        await s.createUser(
          { id: 'u1', email: null, name: 'U', role: 'member', disabledAt: null, createdAt: T0 },
          audit,
        );
        await s.createWorkspace(
          {
            id: 'w1',
            name: 'ws',
            mode: 'stored',
            groups: ['core'],
            tools: null,
            callBudget: 10,
            dailyQuota: null,
            defaultScope: null,
            writePolicy: 'off',
            memberScopes: false,
            disabledAt: null,
            createdAt: T0,
            updatedAt: T0,
          },
          [],
          audit,
        );
        await body(s);
      }),
    );
  };
  const get = (s: Storage, id: string, now = T0 + 1, principal = 'p1') =>
    s.tasks.get(id, principal, now, 'lost');

  describe('mcp tasks', () => {
    test('reads back its own principal only, and only until it expires', async (s) => {
      expect(await s.tasks.create(row('a'), LIMITS)).toBe(true);
      expect(await get(s, 'a')).toEqual(row('a'));
      expect(await get(s, 'a', T0 + 1, 'p2')).toBeUndefined();
      expect(await get(s, 'b')).toBeUndefined();
      expect(await get(s, 'a', T0 + 600_000)).toBeUndefined();
    });

    test('caps working and kept tasks of a user', async (s) => {
      expect(await s.tasks.create(row('a'), LIMITS)).toBe(true);
      expect(await s.tasks.create(row('b'), LIMITS)).toBe(true);
      expect(await s.tasks.create(row('c'), LIMITS)).toBe(false);
      await s.tasks.settle('a', { status: 'completed', result: '{}', message: null, now: T0 + 1 });
      expect(await s.tasks.create(row('c'), LIMITS)).toBe(true);
      await s.tasks.settle('b', { status: 'completed', result: '{}', message: null, now: T0 + 1 });
      expect(await s.tasks.create(row('d'), LIMITS)).toBe(false);
    });

    test('never overwrites a cancelled or settled task', async (s) => {
      await s.tasks.create(row('a'), LIMITS);
      expect(await s.tasks.cancel('a', 'p2', T0 + 1)).toBe(false);
      expect(await s.tasks.renew('a', T0 + 1, T0 + 90_000, 1)).toBe(true);
      expect(await s.tasks.cancel('a', 'p1', T0 + 2)).toBe(true);
      expect(await s.tasks.cancel('a', 'p1', T0 + 3)).toBe(false);
      expect(await s.tasks.renew('a', T0 + 3, T0 + 90_000, 1)).toBe(false);
      expect(
        await s.tasks.settle('a', { status: 'completed', result: '{}', message: null, now: T0 + 4 }),
      ).toBe(false);
      expect(await get(s, 'a')).toMatchObject({ status: 'cancelled', result: null, progress: 1 });
    });

    test('reports a task past its lease as failed, for good', async (s) => {
      await s.tasks.create(row('a'), LIMITS);
      const late = T0 + 60_001;
      expect(await s.tasks.renew('a', late, late + 60_000, 1)).toBe(false);
      expect(await s.tasks.settle('a', { status: 'completed', result: '{}', message: null, now: late })).toBe(
        false,
      );
      expect(await get(s, 'a', late)).toMatchObject({ status: 'failed', message: 'lost' });
      expect(await s.tasks.settle('a', { status: 'completed', result: '{}', message: null, now: late })).toBe(
        false,
      );
    });

    test('purges expired tasks', async (s) => {
      await s.tasks.create(row('a'), LIMITS);
      await s.tasks.create(row('b', { expiresAt: T0 + 900_000 }), LIMITS);
      expect(await s.tasks.purge(T0 + 600_000)).toBe(1);
      expect(await get(s, 'b', T0 + 1)).toBeDefined();
    });
  });
}
