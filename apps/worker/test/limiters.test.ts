// SPDX-License-Identifier: Apache-2.0
// The limiters with fake bindings, and the bucket arithmetic of the Durable Object, in Node.
import { silentLogger } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import {
  createBindingLimiter,
  createBindingThrottle,
  createDurableObjectLimiter,
  type RateLimitBinding,
} from '../src/limiters.ts';
import { classOf, FULL_REFILL_MS, objectNameFor, refill, takeAll } from '../src/rate-buckets.ts';

/** A binding that allows `limit` calls per key, like the real one inside a period, and records every key. */
function fakeBinding(limit: number): RateLimitBinding & { calls: string[] } {
  const counts = new Map<string, number>();
  const calls: string[] = [];
  return {
    calls,
    async limit({ key }) {
      calls.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  };
}
const failing: RateLimitBinding = {
  limit: async () => {
    throw new Error('binding down');
  },
};

describe('binding limiter', () => {
  const make = (token = 3, user = 100, credential = 100) => {
    const b = {
      token: fakeBinding(token),
      user: fakeBinding(user),
      credential: fakeBinding(credential),
      oauth: fakeBinding(2),
      'oauth-register': fakeBinding(1),
      'oauth-global': fakeBinding(1),
    };
    return { b, limiter: createBindingLimiter(b, silentLogger) };
  };

  it('chooses the binding by key class and makes one limit() call per unit of cost', async () => {
    const { b, limiter } = make();
    expect(await limiter.takeAll(['token:t1', 'user:u1'], 2, 0)).toEqual({ ok: true });
    expect(b.token.calls).toEqual(['token:t1', 'token:t1']);
    expect(b.user.calls).toEqual(['user:u1', 'user:u1']);
    await limiter.takeAll(['credential:c1', 'credential:user:u1'], 1, 0);
    expect(b.credential.calls).toEqual(['credential:c1', 'credential:user:u1']);
  });

  it('sends the anonymous OAuth keys to their own bindings (ADR-0019)', async () => {
    const { b, limiter } = make();
    expect(await limiter.takeAll(['oauth:1.2.3.4', 'oauth-register:1.2.3.4'], 1, 0)).toEqual({ ok: true });
    expect(b.oauth.calls).toEqual(['oauth:1.2.3.4']);
    expect(b['oauth-register'].calls).toEqual(['oauth-register:1.2.3.4']);
    expect(b.token.calls).toEqual([]);
    expect((await limiter.take('oauth-register:1.2.3.4', 1, 0)).ok).toBe(false);
  });

  it('refuses after the limit with the binding period as Retry-After', async () => {
    const { limiter } = make(3);
    for (let i = 0; i < 3; i++) expect(await limiter.take('token:t1', 1, 0)).toEqual({ ok: true });
    expect(await limiter.take('token:t1', 1, 0)).toEqual({ ok: false, retryAfterSeconds: 60 });
    expect(await limiter.take('token:t2', 1, 0)).toEqual({ ok: true });
  });

  it('stops at the first refusal; units already taken are not refunded (documented)', async () => {
    const { b, limiter } = make(0);
    expect((await limiter.takeAll(['token:t1', 'user:u1'], 1, 0)).ok).toBe(false);
    expect(b.user.calls).toEqual([]);
    const second = make(100, 0);
    expect((await second.limiter.takeAll(['token:t1', 'user:u1'], 1, 0)).ok).toBe(false);
    expect(second.b.token.calls).toEqual(['token:t1']);
  });

  it('never throws: a failing binding answers ok', async () => {
    const limiter = createBindingLimiter(
      {
        token: failing,
        user: failing,
        credential: failing,
        oauth: failing,
        'oauth-register': failing,
        'oauth-global': failing,
      },
      silentLogger,
    );
    expect(await limiter.takeAll(['token:t1', 'user:u1'], 3, 0)).toEqual({ ok: true });
  });
});

describe('auth failure throttle', () => {
  it('counts a failure per call and refuses the ones over the limit', async () => {
    const throttle = createBindingThrottle(fakeBinding(20), silentLogger);
    for (let i = 0; i < 20; i++) expect(await throttle.fail('203.0.113.7', 0)).toBe(0);
    expect(await throttle.fail('203.0.113.7', 0)).toBe(60);
    expect(await throttle.fail('203.0.113.8', 0)).toBe(0);
  });

  it('never throws', async () => {
    expect(await createBindingThrottle(failing, silentLogger).fail('x', 0)).toBe(0);
  });
});

describe('durable object limiter (client)', () => {
  const perMinute = {
    token: 5,
    user: 10,
    credential: 20,
    oauth: 60,
    'oauth-register': 10,
    'oauth-global': 30,
  };
  const recorder = () => {
    const seen: Array<{ name: string; keys: string[]; cost: number }> = [];
    const ns = {
      getByName: (name: string) => ({
        take: async (keys: string[], cost: number) => {
          seen.push({ name, keys, cost });
          return { ok: true } as const;
        },
      }),
    };
    return { seen, ns };
  };

  it('sends every key of a call to one object, named as ADR-0016 says', async () => {
    const { seen, ns } = recorder();
    const limiter = createDurableObjectLimiter(ns, perMinute, silentLogger);
    await limiter.takeAll(['token:t1', 'user:u1'], 1, 0);
    await limiter.takeAll(['credential:c1'], 1, 0);
    await limiter.takeAll(['credential:c9', 'credential:user:u1'], 1, 0);
    expect(seen.map((s) => s.name)).toEqual(['u:u1', 'c:c1', 'u:u1']);
    expect(seen[0]?.keys).toEqual(['token:t1', 'user:u1']);
  });

  it('answers ok when the object fails or is too slow', async () => {
    const down = {
      getByName: () => ({
        take: async () => {
          throw new Error('down');
        },
      }),
    };
    expect(await createDurableObjectLimiter(down, perMinute, silentLogger).take('token:t', 1, 0)).toEqual({
      ok: true,
    });
    const slow = { getByName: () => ({ take: () => new Promise<never>(() => {}) }) };
    expect(await createDurableObjectLimiter(slow, perMinute, silentLogger, 20).take('token:t', 1, 0)).toEqual(
      {
        ok: true,
      },
    );
  });
});

describe('bucket arithmetic', () => {
  it('classifies keys and routes them', () => {
    expect(classOf('token:a')).toBe('token');
    expect(classOf('credential:user:a')).toBe('credential');
    expect(objectNameFor(['token:t', 'user:u'])).toBe('u:u');
    expect(objectNameFor(['credential:c', 'credential:user:u'])).toBe('u:u');
    expect(objectNameFor(['credential:c'])).toBe('c:c');
    expect(objectNameFor(['token:t'])).toBe('t:t');
    // The global registration bucket is taken on its own, so it lives in one object for everyone.
    expect(objectNameFor(['oauth-global:register'])).toBe('t:register');
  });

  it('takes with cost, refills continuously and refuses with the seconds to wait', () => {
    const cap = 60;
    let state = takeAll([{ state: undefined, capacity: cap }], 60, 0);
    expect(state.decision).toEqual({ ok: true });
    const empty = state.next[0];
    const refused = takeAll([{ state: empty, capacity: cap }], 5, 0);
    expect(refused.decision).toEqual({ ok: false, retryAfterSeconds: 5 });
    expect(refused.next).toEqual([]);
    state = takeAll([{ state: empty, capacity: cap }], 5, 5_000);
    expect(state.decision).toEqual({ ok: true });
    expect(takeAll([{ state: undefined, capacity: cap }], 61, 0).decision).toEqual({
      ok: false,
      retryAfterSeconds: 60,
    });
  });

  it('classifies the OAuth keys, and refills the registration bucket over an hour', () => {
    expect(classOf('oauth:1.2.3.4')).toBe('oauth');
    expect(classOf('oauth-register:1.2.3.4')).toBe('oauth-register');
    expect(classOf('oauth-global:register')).toBe('oauth-global');
    expect(classOf('connection:c1')).toBe('token');
    const used = takeAll([{ state: undefined, capacity: 10, periodMs: 3_600_000 }], 10, 0).next[0];
    const soon = takeAll([{ state: used, capacity: 10, periodMs: 3_600_000 }], 1, 60_000);
    expect(soon.decision).toEqual({ ok: false, retryAfterSeconds: 300 });
    expect(takeAll([{ state: used, capacity: 10, periodMs: 3_600_000 }], 1, 360_000).decision).toEqual({
      ok: true,
    });
  });

  it('debits all buckets or none', () => {
    const low = { tokens: 0, at: 0 };
    const full = { tokens: 10, at: 0 };
    const r = takeAll(
      [
        { state: full, capacity: 10 },
        { state: low, capacity: 10 },
      ],
      1,
      0,
    );
    expect(r.decision.ok).toBe(false);
    expect(r.next).toEqual([]);
  });

  it('a bucket idle for a minute is full again, so it may be pruned', () => {
    expect(refill({ tokens: 0, at: 0 }, 100, FULL_REFILL_MS).tokens).toBe(100);
  });
});
