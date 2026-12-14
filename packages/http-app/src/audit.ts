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

/** `YYYY-MM-DD` in UTC, the day a quota counts in. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}
