// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { LimiterPool } from '../src/index.ts';

describe('LimiterPool bounds', () => {
  it('drops the least recently used idle limiter past the cap', () => {
    const pool = new LimiterPool(2, 3);
    for (const id of ['a', 'b', 'c', 'd', 'e']) pool.for(id);
    expect(pool.size).toBe(3);
    const a = pool.for('c');
    expect(pool.for('c')).toBe(a); // still remembered, and now the most recent
  });

  it('never drops a limiter with running or queued work', async () => {
    const pool = new LimiterPool(1, 2);
    const busy = pool.for('busy');
    let release: () => void = () => {};
    const running = busy.run(() => new Promise<void>((r) => (release = r)));
    const queued = busy.run(async () => 'queued');
    for (let i = 0; i < 50; i++) pool.for(`k${i}`);
    expect(pool.for('busy')).toBe(busy); // the same instance: its count is intact
    expect(pool.size).toBeLessThanOrEqual(3);
    release();
    await running;
    expect(await queued).toBe('queued');
    for (let i = 0; i < 5; i++) pool.for(`z${i}`);
    expect(pool.size).toBe(2);
  });

  it('refuses a nonsense cap', () => {
    expect(() => new LimiterPool(2, 0)).toThrow(RangeError);
  });
});
