// SPDX-License-Identifier: Apache-2.0
// The schedule of search quality monitors on `serve` (ADR-0022): an in-process timer that never overlaps two ticks,
// does not keep the process alive and stops at shutdown.
import type { Logger } from '@livesearch-bridge/core';

export const MONITOR_TICK_MS = 60_000;

export interface MonitorTimer {
  /** No further tick starts; resolves when the running one ended, or after `graceMs`. */
  stop(graceMs: number): Promise<void>;
}

export function startMonitorTimer(
  tick: (shouldStop: () => boolean) => Promise<unknown>,
  logger: Logger,
  intervalMs: number = MONITOR_TICK_MS,
): MonitorTimer {
  let stopped = false;
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (running !== undefined || stopped) return;
    running = tick(() => stopped)
      .then(
        () => undefined,
        (error: unknown) =>
          logger.error('monitor tick failed', { error: error instanceof Error ? error.name : typeof error }),
      )
      .finally(() => {
        running = undefined;
      });
  }, intervalMs);
  timer.unref();
  return {
    async stop(graceMs) {
      stopped = true;
      clearInterval(timer);
      if (running === undefined) return;
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        running,
        new Promise<void>((done) => {
          grace = setTimeout(done, graceMs);
          grace.unref();
        }),
      ]);
      clearTimeout(grace);
    },
  };
}
