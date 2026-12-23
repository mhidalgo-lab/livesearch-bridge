// SPDX-License-Identifier: Apache-2.0
// The `serve` schedule of monitors (ADR-0022): no overlapping ticks, and a stop that waits for the running one.
import { silentLogger } from '@livesearch-bridge/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startMonitorTimer } from '../src/monitor-timer.ts';

afterEach(() => vi.useRealTimers());

describe('monitor timer', () => {
  it('never overlaps ticks, and stops after the one that runs', async () => {
    vi.useFakeTimers();
    let started = 0;
    let finish = (): void => undefined;
    let asked: () => boolean = () => false;
    const timer = startMonitorTimer(
      (shouldStop) => {
        started++;
        asked = shouldStop;
        return new Promise<void>((done) => {
          finish = done;
        });
      },
      silentLogger,
      1000,
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toBe(1);
    let stopped = false;
    const stopping = timer.stop(60_000).then(() => {
      stopped = true;
    });
    expect(asked()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toBe(1);
  });

  it('tells a run that outlasts the grace to stop, and waits for it', async () => {
    vi.useFakeTimers();
    const timer = startMonitorTimer(
      (_shouldStop, stop) => new Promise<void>((done) => stop.addEventListener('abort', () => done())),
      silentLogger,
      1000,
    );
    await vi.advanceTimersByTimeAsync(1000);
    let stopped = false;
    const stopping = timer.stop(5000).then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(stopped).toBe(true);
  });
});
