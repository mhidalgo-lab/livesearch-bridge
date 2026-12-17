// SPDX-License-Identifier: Apache-2.0
// The exact limiter's Durable Object (P4-04, ADR-0016, opt in with LB_RATE_LIMITER=durable-object). SQLite-backed, one
// row per bucket. A call is one RPC and runs as one synchronous SQL transaction, so a take over several buckets is
// atomic and concurrent calls cannot interleave. Rows are pruned by an alarm once they would be full again.
import { DurableObject } from 'cloudflare:workers';
import type { RateClass, RateDecision } from '@livesearch-bridge/http-app';
import {
  type BucketState,
  classOf,
  FULL_REFILL_MS,
  periodOf,
  RATE_CLASSES,
  takeAll,
} from './rate-buckets.ts';

/** The capacity of each class per its period (`RATE_CLASS_PERIOD_MS`), sent with each call. */
export type PerMinute = Readonly<Record<RateClass, number>>;

/** Buckets of the hourly class are kept until they have refilled (one hour); every other class for a minute. */
const HOURLY_PREFIX = 'oauth-register:';
const HOUR_MS = 3_600_000;

const MAX_KEYS_PER_CALL = 4;
const MAX_KEY_LENGTH = 200;
const MAX_COST = 1_000;
const ALARM_DELAY_MS = FULL_REFILL_MS + 1_000;

export class RateLimiterDO extends DurableObject {
  #armed = false;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS buckets (key TEXT PRIMARY KEY, tokens REAL NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID',
    );
  }

  /**
   * Takes `cost` from every bucket in `keys`, or from none. The clock is this object's, so every Worker location
   * agrees. Capacities come with the call (the Worker's configuration), so nothing about limits is stored.
   */
  async take(keys: string[], cost: number, perMinute: PerMinute): Promise<RateDecision> {
    if (
      !Array.isArray(keys) ||
      keys.length < 1 ||
      keys.length > MAX_KEYS_PER_CALL ||
      keys.some((k) => typeof k !== 'string' || k.length === 0 || k.length > MAX_KEY_LENGTH) ||
      !Number.isInteger(cost) ||
      cost < 1 ||
      cost > MAX_COST ||
      RATE_CLASSES.some((c) => !Number.isInteger(perMinute?.[c]) || (perMinute[c] as number) < 1)
    ) {
      throw new RangeError('invalid take');
    }
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const decision = this.ctx.storage.transactionSync(() => {
      const held = keys.map((key) => {
        const row = sql
          .exec<{ tokens: number; at: number }>('SELECT tokens, at FROM buckets WHERE key = ?', key)
          .toArray()[0];
        const state: BucketState | undefined =
          row === undefined ? undefined : { tokens: row.tokens, at: row.at };
        return { state, capacity: perMinute[classOf(key)], periodMs: periodOf(key) };
      });
      const taken = takeAll(held, cost, now);
      keys.forEach((key, i) => {
        const next = taken.next[i];
        if (next === undefined) return;
        sql.exec(
          'INSERT INTO buckets (key, tokens, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET tokens = excluded.tokens, at = excluded.at',
          key,
          next.tokens,
          next.at,
        );
      });
      return taken.decision;
    });
    if (decision.ok) {
      // The take is done and decided; failing to arm the cleanup alarm must not turn it into an error. The next take
      // arms again (`#armed` stays false).
      try {
        await this.#arm(now);
      } catch {
        // Retried by the next allowed take.
      }
    }
    return decision;
  }

  async #arm(now: number): Promise<void> {
    if (this.#armed) return;
    // Set only after the platform accepted the alarm: if either call throws, the next take tries again instead of
    // believing an alarm exists (rows would then stay for good).
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + ALARM_DELAY_MS);
    this.#armed = true;
  }

  /** Deletes the buckets that have refilled completely; reschedules while any remain, so an idle object empties. */
  override async alarm(): Promise<void> {
    this.#armed = false;
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    // `substr` rather than LIKE: `_` and `%` in a key would be wildcards.
    sql.exec(
      'DELETE FROM buckets WHERE at < ? AND substr(key, 1, ?) <> ?',
      now - FULL_REFILL_MS,
      HOURLY_PREFIX.length,
      HOURLY_PREFIX,
    );
    sql.exec(
      'DELETE FROM buckets WHERE at < ? AND substr(key, 1, ?) = ?',
      now - HOUR_MS,
      HOURLY_PREFIX.length,
      HOURLY_PREFIX,
    );
    const left = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM buckets').one().n;
    if (left > 0) {
      this.#armed = true;
      await this.ctx.storage.setAlarm(now + ALARM_DELAY_MS);
    }
  }
}
