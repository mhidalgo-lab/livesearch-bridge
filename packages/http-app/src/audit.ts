// SPDX-License-Identifier: Apache-2.0
import type { OAuthPurgeCounts, Storage } from '@livesearch-bridge/storage';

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
  /** OAuth codes, tokens, connections and unused registered clients (ADR-0019), together. */
  readonly oauth: number;
  readonly changes: number;
  readonly tasks: number;
}

/** The OAuth rows one `purgeAuthState` call deleted, and whether any kind filled its chunk. */
export function oauthPurged(
  r: OAuthPurgeCounts,
  chunk: number,
): { readonly rows: number; readonly full: boolean } {
  const counts = [r.oauthCodes, r.oauthTokens, r.oauthConnections, r.oauthClients];
  return { rows: counts.reduce((a, b) => a + b, 0), full: counts.some((n) => n >= chunk) };
}

/**
 * What `serve` removes next to the audit rows: daily and per-tool usage counters older than the audit retention, and
 * sessions, login transactions, setup codes and OAuth state that can no longer be used. Chunk by chunk until nothing is left.
 */
export async function purgeStaleState(
  storage: Pick<Storage, 'purgeUsage' | 'purgeToolUsage' | 'purgeAuthState' | 'purgeChanges' | 'tasks'>,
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
  let oauth = 0;
  for (let n = CHUNK; n >= CHUNK; ) usage += n = await storage.purgeUsage(day, CHUNK);
  for (let n = CHUNK; n >= CHUNK; ) toolUsage += n = await storage.purgeToolUsage(day, CHUNK);
  for (let more = true; more; ) {
    const r = await storage.purgeAuthState(now, { limit: CHUNK });
    sessions += r.sessions;
    loginTransactions += r.loginTransactions;
    setupCodes += r.setupCodes;
    const o = oauthPurged(r, CHUNK);
    oauth += o.rows;
    more = r.sessions >= CHUNK || r.loginTransactions >= CHUNK || r.setupCodes >= CHUNK || o.full;
  }
  // Changes keep their own retention (ADR-0021: how long one can be undone), whatever the audit retention is.
  let changes = 0;
  for (let n = CHUNK; n >= CHUNK; ) changes += n = await storage.purgeChanges(now, CHUNK);
  // Expired MCP tasks and their stored results (ADR-0025).
  let tasks = 0;
  for (let n = CHUNK; n >= CHUNK; ) tasks += n = await storage.tasks.purge(now, CHUNK);
  return { usage, toolUsage, sessions, loginTransactions, setupCodes, oauth, changes, tasks };
}

/** `YYYY-MM-DD` in UTC, the day a quota counts in. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Stored monitor runs older than the audit retention (ADR-0022), chunk by chunk; returns how many. */
export async function purgeMonitorRuns(
  storage: Pick<Storage, 'monitors'>,
  now: number,
  days: number,
): Promise<number> {
  if (!Number.isInteger(days) || days < 1)
    throw new RangeError('The audit retention is a whole number of days.');
  const CHUNK = 1000;
  let runs = 0;
  for (let n = CHUNK; n >= CHUNK; ) runs += n = await storage.monitors.purgeRuns(now - days * DAY_MS, CHUNK);
  return runs;
}
