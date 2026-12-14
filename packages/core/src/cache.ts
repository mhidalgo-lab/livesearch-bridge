// SPDX-License-Identifier: Apache-2.0
import type { Clock } from './context.ts';

/**
 * A small LRU with a time-to-live, for metadata that is the same for every caller of a scope (attribute metadata).
 * A host owns one per process. Only completed values are stored: an in-flight request is never shared between calls.
 */
export class TtlCache<V> {
  readonly #entries = new Map<string, { value: V; expires: number }>();
  readonly #max: number;
  readonly #ttlMs: number;
  readonly #clock: Clock;

  constructor(options: { max: number; ttlMs: number; clock: Clock }) {
    this.#max = options.max;
    this.#ttlMs = options.ttlMs;
    this.#clock = options.clock;
  }

  get(key: string): V | undefined {
    const hit = this.#entries.get(key);
    if (hit === undefined) return undefined;
    if (hit.expires <= this.#clock.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    // Refresh recency.
    this.#entries.delete(key);
    this.#entries.set(key, hit);
    return hit.value;
  }

  set(key: string, value: V): void {
    this.#entries.delete(key);
    this.#entries.set(key, { value, expires: this.#clock.now() + this.#ttlMs });
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  get size(): number {
    return this.#entries.size;
  }
}

/** How long a kind of response may be reused. `none`: never cached. */
export type CacheClass = 'metadata' | 'search' | 'none';

/** Default time-to-live per class (P2-15): metadata and the category tree change rarely, searches often. */
export const CACHE_TTL_MS: Readonly<Record<Exclude<CacheClass, 'none'>, number>> = Object.freeze({
  metadata: 10 * 60_000,
  search: 30_000,
});

export interface CachedResponse<V> {
  readonly value: V;
  /** Milliseconds since the response was received. */
  readonly ageMs: number;
}

/**
 * The response cache (P2-15): completed upstream responses, keyed by the caller of `queryLiveSearch` with the
 * credential fingerprint, the scope fingerprint, the document and its variables, so an entry is never shared across
 * credentials or scopes. Bounded by entries and by approximate bytes; least recently used entries go first. Web
 * runtime only (a Map), so every host can use it. Only completed responses are stored, never in-flight requests.
 */
export class ResponseCache {
  readonly #entries = new Map<string, { value: unknown; stored: number; expires: number; bytes: number }>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #clock: Clock;
  #bytes = 0;

  constructor(options: { maxEntries: number; maxBytes: number; clock: Clock }) {
    this.#maxEntries = options.maxEntries;
    this.#maxBytes = options.maxBytes;
    this.#clock = options.clock;
  }

  get<V>(key: string): CachedResponse<V> | undefined {
    const hit = this.#entries.get(key);
    if (hit === undefined) return undefined;
    const now = this.#clock.now();
    if (hit.expires <= now) {
      this.#delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, hit);
    return { value: hit.value as V, ageMs: Math.max(0, now - hit.stored) };
  }

  /** Stores a value of about `bytes` bytes. A value larger than a quarter of the cache is not stored. */
  set(key: string, value: unknown, ttlMs: number, bytes: number): void {
    this.#delete(key);
    if (ttlMs <= 0 || bytes > this.#maxBytes / 4) return;
    const now = this.#clock.now();
    this.#entries.set(key, { value, stored: now, expires: now + ttlMs, bytes });
    this.#bytes += bytes;
    while (this.#entries.size > this.#maxEntries || this.#bytes > this.#maxBytes) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#delete(oldest);
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  #delete(key: string): void {
    const e = this.#entries.get(key);
    if (e === undefined) return;
    this.#bytes -= e.bytes;
    this.#entries.delete(key);
  }
}
