// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { createTokenBucketLimiter, purgeExpiredAudit, utcDay } from '../src/index.ts';

const rules = { token: 3, user: 6, credential: 60 };

describe('token bucket limiter', () => {
  it('allows a burst up to the per-minute limit, then refuses with the wait', () => {
    const rl = createTokenBucketLimiter({ perMinute: rules });
    expect([1, 2, 3].map(() => rl.take('token:a', 1, 0).ok)).toEqual([true, true, true]);
    const refused = rl.take('token:a', 1, 0);
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 20 });
  });

  it('refills over time and keeps keys apart', () => {
    const rl = createTokenBucketLimiter({ perMinute: rules });
    for (let i = 0; i < 3; i++) rl.take('token:a', 1, 0);
    expect(rl.take('token:a', 1, 10_000).ok).toBe(false);
    expect(rl.take('token:a', 1, 20_000).ok).toBe(true);
    expect(rl.take('token:b', 1, 0).ok).toBe(true);
    // Different classes have different limits.
    for (let i = 0; i < 6; i++) expect(rl.take('user:a', 1, 0).ok).toBe(true);
    expect(rl.take('user:a', 1, 0).ok).toBe(false);
  });

  it('never exceeds its capacity after a long idle time and handles a clock that goes back', () => {
    const rl = createTokenBucketLimiter({ perMinute: rules });
    expect(rl.take('token:a', 1, 1_000_000).ok).toBe(true);
    const oks = [1, 2, 3, 4].map(() => rl.take('token:a', 1, 9_000_000).ok);
    expect(oks).toEqual([true, true, true, false]);
    expect(rl.take('token:a', 1, 0).ok).toBe(false);
  });

  it('refuses a cost above the capacity and validates the rules', () => {
    const rl = createTokenBucketLimiter({ perMinute: rules });
    expect(rl.take('token:a', 4, 0)).toEqual({ ok: false, retryAfterSeconds: 60 });
    expect(() => createTokenBucketLimiter({ perMinute: { ...rules, token: 0 } })).toThrow(RangeError);
  });

  it('bounds memory: the least recently used bucket is dropped (and so starts full again)', () => {
    const rl = createTokenBucketLimiter({ perMinute: rules, maxKeys: 2 });
    for (let i = 0; i < 3; i++) rl.take('token:a', 1, 0);
    rl.take('token:b', 1, 0);
    rl.take('token:c', 1, 0);
    expect(rl.take('token:a', 1, 0).ok).toBe(true);
    for (let i = 0; i < 1000; i++) rl.take(`token:k${i}`, 1, 0);
  });
});

describe('audit retention', () => {
  it('purges rows older than the retention', async () => {
    let before = -1;
    const n = await purgeExpiredAudit(
      {
        purgeAudit: async (b) => {
          before = b;
          return 7;
        },
      },
      100 * 86_400_000,
      90,
    );
    expect(n).toBe(7);
    expect(before).toBe(10 * 86_400_000);
    await expect(purgeExpiredAudit({ purgeAudit: async () => 0 }, 0, 0)).rejects.toThrow(RangeError);
  });

  it('formats the UTC day', () => {
    expect(utcDay(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe('2026-12-31');
  });
});
