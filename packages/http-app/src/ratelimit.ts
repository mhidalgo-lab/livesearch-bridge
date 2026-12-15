// SPDX-License-Identifier: Apache-2.0
// Rate limiting (P3-07, ADR-0015): a small interface the host can implement (phase 4: Workers), and an in-memory
// token-bucket implementation for a single process.

export type RateDecision = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };

/**
 * Takes `cost` units from the bucket named `key` at time `now` (epoch milliseconds). Keys are `token:{id}`,
 * `user:{id}` and `credential:{id}`. Never throws; an implementation that cannot decide answers `ok`. May answer
 * asynchronously (a Workers limiter asks a binding); callers await.
 */
export interface RateLimiter {
  take(key: string, cost: number, now: number): RateDecision | Promise<RateDecision>;
  /**
   * Takes `cost` units from every bucket in `keys`, or from none: when one refuses, nothing is debited and the
   * refusal is returned. Used so a refusal by the user bucket never leaves the token bucket charged.
   */
  takeAll(keys: readonly string[], cost: number, now: number): RateDecision | Promise<RateDecision>;
}

/** The in-memory limiter answers synchronously (the Node host); it is still a `RateLimiter`. */
export interface SyncRateLimiter extends RateLimiter {
  take(key: string, cost: number, now: number): RateDecision;
  takeAll(keys: readonly string[], cost: number, now: number): RateDecision;
}

export type RateClass = 'token' | 'user' | 'credential';

export interface TokenBucketOptions {
  /** Units per minute for each key class (the bucket holds one minute's worth, so a burst up to it is allowed). */
  readonly perMinute: Readonly<Record<RateClass, number>>;
  /**
   * Most buckets remembered per key class (default 10 000); the least recently used of that class is dropped, which
   * only refills it. Classes have separate maps, so churn in one class (say, one user cycling pass-through keys)
   * never evicts the buckets of another.
   */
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
export function createTokenBucketLimiter(options: TokenBucketOptions): SyncRateLimiter {
  const maxKeys = options.maxKeys ?? 10_000;
  for (const [name, n] of Object.entries(options.perMinute)) {
    if (!Number.isInteger(n) || n < 1)
      throw new RangeError(`The ${name} rate limit must be a positive integer.`);
  }
  const maps: Record<RateClass, Map<string, Bucket>> = {
    token: new Map(),
    user: new Map(),
    credential: new Map(),
  };

  /** The refilled bucket for `key`, marked most recently used (created full when unknown). */
  const touch = (key: string, now: number): { bucket: Bucket; capacity: number; perMs: number } => {
    const cls = classOf(key);
    const buckets = maps[cls];
    const capacity = options.perMinute[cls];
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
    return { bucket, capacity, perMs };
  };

  const takeAll = (keys: readonly string[], cost: number, now: number): RateDecision => {
    const held = keys.map((key) => touch(key, now));
    let wait = 0;
    for (const { bucket, capacity, perMs } of held) {
      if (cost > capacity) wait = Math.max(wait, 60);
      else if (bucket.tokens < cost) {
        wait = Math.max(wait, Math.max(1, Math.ceil((cost - bucket.tokens) / perMs / 1000)));
      }
    }
    if (wait > 0) return { ok: false, retryAfterSeconds: wait };
    for (const { bucket } of held) bucket.tokens -= cost;
    return { ok: true };
  };
  return { take: (key, cost, now) => takeAll([key], cost, now), takeAll };
}
