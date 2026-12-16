// SPDX-License-Identifier: Apache-2.0
import type { Storage } from '@livesearch-bridge/storage';

const DAY_MS = 86_400_000;

/** Deletes audit rows older than `days` days; returns how many (P3-08). */
export async function purgeExpiredAudit(
  storage: Pick<Storage, 'purgeAudit'>,
  now: number,
  days: number,
): Promise<number> {
  if (!Number.isInteger(days) || days < 1)
    throw new RangeError('The audit retention is a whole number of days.');
  return storage.purgeAudit(now - days * DAY_MS);
}

export interface StalePurged {
  readonly usage: number;
  readonly toolUsage: number;
  readonly sessions: number;
  readonly loginTransactions: number;
  readonly setupCodes: number;
}

/**
 * What `serve` removes next to the audit rows: daily and per-tool usage counters older than the audit retention, and
 * sessions, login transactions and setup codes that can no longer be used. Chunk by chunk until nothing is left.
 */
export async function purgeStaleState(
  storage: Pick<Storage, 'purgeUsage' | 'purgeToolUsage' | 'purgeAuthState'>,
  now: number,
  days: number,
): Promise<StalePurged> {
  if (!Number.isInteger(days) || days < 1)
    throw new RangeError('The audit retention is a whole number of days.');
  const CHUNK = 1000;
  const day = utcDay(now - days * DAY_MS);
  let usage = 0;
  let toolUsage = 0;
  let sessions = 0;
  let loginTransactions = 0;
  let setupCodes = 0;
  for (let n = CHUNK; n >= CHUNK; ) usage += n = await storage.purgeUsage(day, CHUNK);
  for (let n = CHUNK; n >= CHUNK; ) toolUsage += n = await storage.purgeToolUsage(day, CHUNK);
  for (let more = true; more; ) {
    const r = await storage.purgeAuthState(now, { limit: CHUNK });
    sessions += r.sessions;
    loginTransactions += r.loginTransactions;
    setupCodes += r.setupCodes;
    more = r.sessions >= CHUNK || r.loginTransactions >= CHUNK || r.setupCodes >= CHUNK;
  }
  return { usage, toolUsage, sessions, loginTransactions, setupCodes };
}

/** `YYYY-MM-DD` in UTC, the day a quota counts in. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}
