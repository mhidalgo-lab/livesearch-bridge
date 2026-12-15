// SPDX-License-Identifier: Apache-2.0
// Rate limiting (P3-07, ADR-0015): a small interface the host can implement (phase 4: Workers), and an in-memory
// token-bucket implementation for a single process.

export type RateDecision = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };

/**
 * Takes `cost` units from the bucket named `key` at time `now` (epoch milliseconds). Keys are `token:{id}`,
 * `user:{id}` and `credential:{id}`. Never throws; an implementation that cannot decide answers `ok`.
 */
export interface RateLimiter {
  take(key: string, cost: number, now: number): RateDecision;
}

export type RateClass = 'token' | 'user' | 'credential';

export interface TokenBucketOptions {
  /** Units per minute for each key class (the bucket holds one minute's worth, so a burst up to it is allowed). */
  readonly perMinute: Readonly<Record<RateClass, number>>;
  /** Most buckets remembered (default 10 000); the least recently used is dropped, which only refills it. */
  readonly maxKeys?: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

function classOf(key: string): RateClass {
  const prefix = key.slice(0, key.indexOf(':'));
  return prefix === 'user' || prefix === 'credential' ? prefix : 'token';
}

/**
 * In-memory token buckets with bounded memory. A request is refused (with the seconds until it would fit) instead
 * of queued, so a flood costs one map lookup. State is per process: run one server process per database.
 */
export function createTokenBucketLimiter(options: TokenBucketOptions): RateLimiter {
  const maxKeys = options.maxKeys ?? 10_000;
  for (const [name, n] of Object.entries(options.perMinute)) {
    if (!Number.isInteger(n) || n < 1)
      throw new RangeError(`The ${name} rate limit must be a positive integer.`);
  }
  const buckets = new Map<string, Bucket>();
  return {
    take(key, cost, now) {
      const capacity = options.perMinute[classOf(key)];
      const perMs = capacity / 60_000;
      let bucket = buckets.get(key);
      buckets.delete(key);
      if (bucket === undefined) bucket = { tokens: capacity, at: now };
      else if (now > bucket.at) {
        bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.at) * perMs);
        bucket.at = now;
      }
      buckets.set(key, bucket);
      while (buckets.size > maxKeys) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
      if (cost > capacity) return { ok: false, retryAfterSeconds: 60 };
      if (bucket.tokens >= cost) {
        bucket.tokens -= cost;
        return { ok: true };
      }
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((cost - bucket.tokens) / perMs / 1000)) };
    },
  };
}
