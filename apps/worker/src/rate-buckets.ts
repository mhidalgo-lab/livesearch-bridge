// SPDX-License-Identifier: Apache-2.0
// Token-bucket arithmetic of the Durable Object limiter (P4-04), free of storage so it is tested in Node. Same rules as
// the in-memory limiter of `@livesearch-bridge/http-app`: a bucket holds one minute's worth of units and refills
// continuously; a call takes `cost` units from every bucket it names, or from none.
import type { RateClass, RateDecision } from '@livesearch-bridge/http-app';

export interface BucketState {
  readonly tokens: number;
  /** Epoch milliseconds of the last refill. */
  readonly at: number;
}

/** A bucket idle for this long has refilled completely, so it is the same as no bucket and may be deleted. */
export const FULL_REFILL_MS = 60_000;

export const RATE_CLASSES: readonly RateClass[] = ['token', 'user', 'credential'];

export function classOf(key: string): RateClass {
  const prefix = key.slice(0, key.indexOf(':'));
  return prefix === 'user' || prefix === 'credential' ? prefix : 'token';
}

/** The bucket as it stands at `now`: refilled, or full when unknown. */
export function refill(state: BucketState | undefined, capacity: number, now: number): BucketState {
  if (state === undefined) return { tokens: capacity, at: now };
  if (now <= state.at) return state;
  return {
    tokens: Math.min(capacity, state.tokens + ((now - state.at) * capacity) / FULL_REFILL_MS),
    at: now,
  };
}

export interface TakeResult {
  readonly decision: RateDecision;
  /** The buckets to store (same order as the input); empty when refused, because nothing is debited then. */
  readonly next: readonly BucketState[];
}

/** All-or-nothing take of `cost` from every bucket. `held[i].capacity` is that bucket's per-minute limit. */
export function takeAll(
  held: ReadonlyArray<{ state: BucketState | undefined; capacity: number }>,
  cost: number,
  now: number,
): TakeResult {
  const filled = held.map(({ state, capacity }) => ({ bucket: refill(state, capacity, now), capacity }));
  let wait = 0;
  for (const { bucket, capacity } of filled) {
    if (cost > capacity) wait = Math.max(wait, 60);
    else if (bucket.tokens < cost) {
      const perMs = capacity / FULL_REFILL_MS;
      wait = Math.max(wait, Math.max(1, Math.ceil((cost - bucket.tokens) / perMs / 1000)));
    }
  }
  if (wait > 0) return { decision: { ok: false, retryAfterSeconds: wait }, next: [] };
  return {
    decision: { ok: true },
    next: filled.map(({ bucket }) => ({ tokens: bucket.tokens - cost, at: bucket.at })),
  };
}

/** The object that holds the buckets named by `keys` (see ADR-0016). Every key of one call goes to that one object. */
export function objectNameFor(keys: readonly string[]): string {
  for (const key of keys) {
    if (key.startsWith('user:')) return `u:${key.slice(5)}`;
    if (key.startsWith('credential:user:')) return `u:${key.slice(16)}`;
  }
  const first = keys[0] ?? '';
  if (first.startsWith('credential:')) return `c:${first.slice(11)}`;
  return `t:${first.slice(first.indexOf(':') + 1)}`;
}
