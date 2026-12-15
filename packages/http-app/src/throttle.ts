// SPDX-License-Identifier: Apache-2.0
// The authentication failure throttle as the app sees it (ADR-0015, ADR-0016): one call per failed attempt. Node keeps
// counts in memory; the Worker host asks the Rate Limiting binding (phase 4).
import type { FailureThrottle } from '@livesearch-bridge/auth';

export interface AuthFailureThrottle {
  /**
   * Records one failed authentication by `clientKey` at `now` (epoch milliseconds) and answers the seconds the client
   * must wait, or 0 when it is not throttled. Called only after verification failed, so a valid token is never
   * counted or refused. Never throws; an implementation that cannot decide answers 0.
   */
  fail(clientKey: string, now: number): number | Promise<number>;
}

/** The in-memory throttle of `@livesearch-bridge/auth` as an `AuthFailureThrottle` (one process). */
export function memoryFailureThrottle(throttle: FailureThrottle): AuthFailureThrottle {
  return {
    fail(clientKey, now) {
      throttle.record(clientKey, now);
      return throttle.isThrottled(clientKey, now);
    },
  };
}
