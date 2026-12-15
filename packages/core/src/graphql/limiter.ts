// SPDX-License-Identifier: Apache-2.0
import type { Limiter } from '../context.ts';

/** Default upstream calls in flight per credential (ADR-0009). */
export const DEFAULT_CONCURRENCY = 5;
export const MAX_CONCURRENCY = 25;

/** Most limiters a pool remembers (idle ones are dropped least recently used first). */
export const DEFAULT_MAX_LIMITERS = 10_000;

/** A limiter that can say whether anything is running or queued on it. */
interface TrackedLimiter extends Limiter {
  idle(): boolean;
}

/** FIFO counting semaphore. */
export function createSemaphoreLimiter(max: number = DEFAULT_CONCURRENCY): Limiter {
  return trackedSemaphore(max);
}

function trackedSemaphore(max: number): TrackedLimiter {
  if (!Number.isInteger(max) || max < 1 || max > MAX_CONCURRENCY) {
    throw new RangeError(`Concurrency must be an integer between 1 and ${MAX_CONCURRENCY}.`);
  }
  let active = 0;
  const waiting: Array<() => void> = [];
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  return {
    idle: () => active === 0 && waiting.length === 0,
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active < max) active++;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

/**
 * One limiter per credential id. The host owns the pool for the life of the process; core keeps no module state.
 * It holds counters only, never request data. Memory is bounded: past `maxLimiters` the least recently used limiter
 * is dropped, but never one with running or queued work (the pool may exceed the cap while all of them are busy).
 * A dropped limiter was idle, so dropping it only forgets a count of zero.
 */
export class LimiterPool {
  readonly #limiters = new Map<string, TrackedLimiter>();
  readonly #max: number;
  readonly #maxLimiters: number;

  constructor(max: number = DEFAULT_CONCURRENCY, maxLimiters: number = DEFAULT_MAX_LIMITERS) {
    createSemaphoreLimiter(max); // validate early
    if (!Number.isInteger(maxLimiters) || maxLimiters < 1) {
      throw new RangeError('The most limiters must be a positive integer.');
    }
    this.#max = max;
    this.#maxLimiters = maxLimiters;
  }

  /** Limiters currently remembered. */
  get size(): number {
    return this.#limiters.size;
  }

  for(credentialId: string): Limiter {
    let limiter = this.#limiters.get(credentialId);
    if (limiter) this.#limiters.delete(credentialId);
    else limiter = trackedSemaphore(this.#max);
    this.#limiters.set(credentialId, limiter);
    if (this.#limiters.size > this.#maxLimiters) this.#evict(credentialId);
    return limiter;
  }

  #evict(keep: string): void {
    for (const [id, limiter] of this.#limiters) {
      if (this.#limiters.size <= this.#maxLimiters) return;
      if (id !== keep && limiter.idle()) this.#limiters.delete(id);
    }
  }
}
