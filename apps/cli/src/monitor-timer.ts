// SPDX-License-Identifier: Apache-2.0
// The schedule of search quality monitors on `serve` (ADR-0022): an in-process timer that never overlaps two ticks,
// does not keep the process alive and stops at shutdown.
import type { Logger } from '@livesearch-bridge/core';

export const MONITOR_TICK_MS = 60_000;

export interface MonitorTimer {
  /**
   * No further tick starts. The running one has `graceMs` to end, is then told to stop, and has as long again to
   * write what it did.
   */
  stop(graceMs: number): Promise<void>;
}

export function startMonitorTimer(
  tick: (shouldStop: () => boolean, stop: AbortSignal) => Promise<unknown>,
  logger: Logger,
  intervalMs: number = MONITOR_TICK_MS,
): MonitorTimer {
  let stopped = false;
  const abort = new AbortController();
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (running !== undefined || stopped) return;
    running = tick(() => stopped, abort.signal)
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
      const ended = async (): Promise<void> => {
        if (running === undefined) return;
        let grace: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          running,
          new Promise<void>((done) => {
            grace = setTimeout(done, graceMs);
          }),
        ]);
        clearTimeout(grace);
      };
      await ended();
      abort.abort();
      await ended();
    },
  };
}
