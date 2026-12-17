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

/**
 * Key classes. `oauth` (`oauth:{address}`, and `oauth:user:{id}` for the signed-in authorization endpoint) and
 * `oauth-register` (`oauth-register:{address}`) bound the OAuth endpoints (ADR-0019); `oauth-global`
 * (`oauth-global:register`) caps registrations from everyone together. Every other prefix (`token:`, `connection:`,
 * `login:` ...) counts in the `token` class.
 */
export type RateClass = 'token' | 'user' | 'credential' | 'oauth' | 'oauth-register' | 'oauth-global';

/** The classes whose limits come from configuration. */
export type ConfiguredRateClass = 'token' | 'user' | 'credential';

/** Requests per period on the anonymous OAuth endpoints, per client address (ADR-0019). Not configurable. */
export const OAUTH_RATE_LIMIT_PER_MINUTE = 60;
/** Client registrations per hour, per client address (ADR-0019). */
export const OAUTH_REGISTER_LIMIT_PER_HOUR = 10;
/** Client registrations per hour from all addresses together (ADR-0019 amendment), so many addresses cannot fill the cap. */
export const OAUTH_REGISTER_GLOBAL_LIMIT_PER_HOUR = 30;
/** The bucket every registration also takes. */
export const OAUTH_REGISTER_GLOBAL_KEY = 'oauth-global:register';

/** How long a bucket of each class takes to refill completely; its capacity is the limit per that period. */
export const RATE_CLASS_PERIOD_MS: Readonly<Record<RateClass, number>> = Object.freeze({
  token: 60_000,
  user: 60_000,
  credential: 60_000,
  oauth: 60_000,
  'oauth-register': 3_600_000,
  'oauth-global': 3_600_000,
});

/** The capacity of every class: the configured three plus the fixed OAuth limits. */
export function rateCapacities(
  perMinute: Readonly<Record<ConfiguredRateClass, number>>,
): Readonly<Record<RateClass, number>> {
  return {
    token: perMinute.token,
    user: perMinute.user,
    credential: perMinute.credential,
    oauth: OAUTH_RATE_LIMIT_PER_MINUTE,
    'oauth-register': OAUTH_REGISTER_LIMIT_PER_HOUR,
    'oauth-global': OAUTH_REGISTER_GLOBAL_LIMIT_PER_HOUR,
  };
}

/** The class of a bucket key, by its prefix. */
export function rateClassOf(key: string): RateClass {
  const prefix = key.slice(0, key.indexOf(':'));
  return prefix === 'user' ||
    prefix === 'credential' ||
    prefix === 'oauth' ||
    prefix === 'oauth-register' ||
    prefix === 'oauth-global'
    ? prefix
    : 'token';
}

export interface TokenBucketOptions {
  /**
   * Units per minute for each configured key class (the bucket holds one minute's worth, so a burst up to it is
   * allowed). The OAuth classes use the fixed limits above.
   */
  readonly perMinute: Readonly<Record<ConfiguredRateClass, number>>;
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
  const capacities = rateCapacities(options.perMinute);
  const maps: Record<RateClass, Map<string, Bucket>> = {
    token: new Map(),
    user: new Map(),
    credential: new Map(),
    oauth: new Map(),
    'oauth-register': new Map(),
    'oauth-global': new Map(),
  };

  /** The refilled bucket for `key`, marked most recently used (created full when unknown). */
  const touch = (key: string, now: number): { bucket: Bucket; capacity: number; perMs: number } => {
    const cls = rateClassOf(key);
    const buckets = maps[cls];
    const capacity = capacities[cls];
    const perMs = capacity / RATE_CLASS_PERIOD_MS[cls];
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
      if (cost > capacity) wait = Math.max(wait, Math.ceil(capacity / perMs / 1000));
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
