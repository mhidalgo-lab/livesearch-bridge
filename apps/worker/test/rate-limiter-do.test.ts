// SPDX-License-Identifier: Apache-2.0
// The Durable Object class over a real SQLite (node:sqlite stands in for `ctx.storage.sql`): atomic takes, exact
// accounting, and the alarm that evicts buckets that have refilled.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiterDO } from '../src/rate-limiter-do.ts';

function makeObject() {
  const db = new DatabaseSync(':memory:');
  let alarm: number | null = null;
  const faults = { alarm: false };
  const sql = {
    exec(query: string, ...bindings: Array<string | number>) {
      const statement = db.prepare(query);
      let rows: unknown[] = [];
      if (/^\s*select/i.test(query)) rows = statement.all(...bindings) as unknown[];
      else statement.run(...bindings);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        db.exec('BEGIN');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      getAlarm: async () => {
        if (faults.alarm) throw new Error('getAlarm failed');
        return alarm;
      },
      setAlarm: async (at: number) => {
        if (faults.alarm) throw new Error('setAlarm failed');
        alarm = at;
      },
    },
  };
  const object = new RateLimiterDO(ctx as never, {});
  const rows = () => (db.prepare('SELECT COUNT(*) AS n FROM buckets').get() as { n: number }).n;
  return { object, rows, alarmAt: () => alarm, faults };
}

const PER_MINUTE = { token: 5, user: 10, credential: 20, oauth: 3, 'oauth-register': 2, 'oauth-global': 4 };

describe('RateLimiterDO', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it('counts exactly and refuses the unit that does not fit', async () => {
    const { object } = makeObject();
    for (let i = 0; i < 5; i++) expect(await object.take(['token:t'], 1, PER_MINUTE)).toEqual({ ok: true });
    expect(await object.take(['token:t'], 1, PER_MINUTE)).toEqual({ ok: false, retryAfterSeconds: 12 });
    vi.advanceTimersByTime(12_000);
    expect(await object.take(['token:t'], 1, PER_MINUTE)).toEqual({ ok: true });
  });

  it('takes from every bucket or from none', async () => {
    const { object } = makeObject();
    for (let i = 0; i < 5; i++) await object.take(['token:t'], 1, PER_MINUTE);
    // The token bucket is empty: the user bucket must not be charged by the refused call.
    expect((await object.take(['token:t', 'user:u'], 1, PER_MINUTE)).ok).toBe(false);
    for (let i = 0; i < 10; i++) expect((await object.take(['user:u'], 1, PER_MINUTE)).ok).toBe(true);
    expect((await object.take(['user:u'], 1, PER_MINUTE)).ok).toBe(false);
  });

  it('arms the alarm again after a failure to arm it, and the take still answers', async () => {
    const { object, alarmAt, faults } = makeObject();
    faults.alarm = true;
    expect(await object.take(['token:a'], 1, PER_MINUTE)).toEqual({ ok: true });
    expect(alarmAt()).toBeNull();
    faults.alarm = false;
    expect(await object.take(['token:a'], 1, PER_MINUTE)).toEqual({ ok: true });
    expect(alarmAt()).not.toBeNull();
  });

  it('charges a cost in one step', async () => {
    const { object } = makeObject();
    expect((await object.take(['token:t'], 3, PER_MINUTE)).ok).toBe(true);
    expect((await object.take(['token:t'], 3, PER_MINUTE)).ok).toBe(false);
    expect((await object.take(['token:t'], 2, PER_MINUTE)).ok).toBe(true);
  });

  it('evicts buckets that have refilled, with one alarm, and stops when empty', async () => {
    const { object, rows, alarmAt } = makeObject();
    await object.take(['token:a', 'user:u'], 1, PER_MINUTE);
    await object.take(['token:b'], 1, PER_MINUTE);
    expect(rows()).toBe(3);
    expect(alarmAt()).toBe(1_000_000 + 61_000);
    vi.advanceTimersByTime(30_000);
    await object.take(['token:b'], 1, PER_MINUTE);
    vi.advanceTimersByTime(31_000);
    await object.alarm();
    // a and u were last touched 61 s ago (full again, gone); b was touched 31 s ago (kept) and the alarm is re-armed.
    expect(rows()).toBe(1);
    expect(alarmAt()).toBe(1_061_000 + 61_000);
    vi.advanceTimersByTime(61_000);
    await object.alarm();
    expect(rows()).toBe(0);
  });

  it('rejects malformed calls', async () => {
    const { object } = makeObject();
    await expect(object.take([], 1, PER_MINUTE)).rejects.toThrow();
    await expect(object.take(['token:t'], 0, PER_MINUTE)).rejects.toThrow();
    await expect(object.take(['token:t'], 1, { ...PER_MINUTE, user: 0 })).rejects.toThrow();
    await expect(object.take(['x'.repeat(300)], 1, PER_MINUTE)).rejects.toThrow();
  });
});
