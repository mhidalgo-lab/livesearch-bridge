// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ConfigError, loadWorkerConfig, settingsOf } from '../src/config.ts';
import { PLAN_PRESETS } from '../src/plan.ts';
import { randomKey } from './keys.ts';

const base = (extra: Record<string, string> = {}): Record<string, string> => ({
  LB_MASTER_KEY: randomKey(),
  ...extra,
});

describe('worker config', () => {
  it('defaults to the free preset, any host, no bootstrap, binding limiter', () => {
    const c = loadWorkerConfig(base());
    expect(c.plan).toBe(PLAN_PRESETS.free);
    expect(c.allowedHosts).toBeUndefined();
    expect(c.allowedOrigins).toEqual([]);
    expect(c.bootstrapSecret).toBeUndefined();
    expect(c.rateLimiter).toBe('binding');
    expect(c.auditRetentionDays).toBe(90);
    expect(c.limits.callBudget).toBe(20);
    expect(c.concurrency).toBe(4);
    expect(c.limits.requestTimeoutMs).toBe(15_000);
    expect(c.masterKeys).toHaveLength(1);
  });

  it('the paid preset raises the ceilings', () => {
    const c = loadWorkerConfig(base({ LB_PLAN: 'paid' }));
    expect(c.plan).toBe(PLAN_PRESETS.paid);
    expect(c.limits.callBudget).toBe(100);
    expect(c.concurrency).toBe(5);
    expect(c.limits.requestTimeoutMs).toBe(20_000);
    expect(loadWorkerConfig(base({ LB_PLAN: 'paid', LB_CONCURRENCY: '6' })).concurrency).toBe(6);
  });

  it('refuses a value above the plan preset instead of clamping it', () => {
    expect(() => loadWorkerConfig(base({ LB_CALL_BUDGET: '21' }))).toThrow(/LB_CALL_BUDGET/);
    expect(() => loadWorkerConfig(base({ LB_CONCURRENCY: '5' }))).toThrow(/LB_CONCURRENCY/);
    expect(() => loadWorkerConfig(base({ LB_LIMITS_TIMEOUT_MS: '15001' }))).toThrow(/LB_LIMITS_TIMEOUT_MS/);
    expect(loadWorkerConfig(base({ LB_CALL_BUDGET: '5', LB_CONCURRENCY: '2' })).limits.callBudget).toBe(5);
    expect(() => loadWorkerConfig(base({ LB_PLAN: 'enterprise' }))).toThrow(/LB_PLAN/);
  });

  it('fails on an unknown LB_ name but ignores other names and the live-suite prefixes', () => {
    expect(() => loadWorkerConfig(base({ LB_TRUST_PROXY: 'true' }))).toThrow(/LB_TRUST_PROXY/);
    expect(() => loadWorkerConfig(base({ LB_SERVE_PORT: '1' }))).toThrow(/Unknown setting/);
    expect(loadWorkerConfig(base({ LB_LIVE_API_KEY: 'x' }))).toBeDefined();
    // Bindings are objects, not settings.
    expect(Object.keys(settingsOf({ DB: {}, LB_PLAN: 'free', OTHER: 'x' }))).toEqual(['LB_PLAN']);
  });

  it('requires a valid master key and never prints it', () => {
    const canary = 'canary-not-a-key-0451';
    for (const env of [{}, { LB_MASTER_KEY: '' }, { LB_MASTER_KEY: canary }]) {
      try {
        loadWorkerConfig(env);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as Error).message).not.toContain(canary);
        expect((error as Error).message).toContain('LB_MASTER_KEY');
      }
    }
    const two = `${randomKey()},${randomKey()}`;
    expect(loadWorkerConfig({ LB_MASTER_KEY: two }).masterKeys).toHaveLength(2);
  });

  it('checks the bootstrap secret length, hosts and origins', () => {
    expect(() => loadWorkerConfig(base({ LB_BOOTSTRAP_SECRET: 'x'.repeat(31) }))).toThrow(/32 characters/);
    const secret = 'y'.repeat(32);
    expect(loadWorkerConfig(base({ LB_BOOTSTRAP_SECRET: secret })).bootstrapSecret).toBe(secret);
    expect(
      loadWorkerConfig(base({ LB_ALLOWED_HOSTS: 'Team.Example.com, other.example' })).allowedHosts,
    ).toEqual(['team.example.com', 'other.example']);
    expect(() => loadWorkerConfig(base({ LB_ALLOWED_HOSTS: '*.example.com' }))).toThrow(/LB_ALLOWED_HOSTS/);
    expect(() => loadWorkerConfig(base({ LB_ALLOWED_ORIGINS: 'https://app.example/' }))).toThrow(
      /LB_ALLOWED_ORIGINS/,
    );
    expect(loadWorkerConfig(base({ LB_ALLOWED_ORIGINS: 'https://app.example' })).allowedOrigins).toEqual([
      'https://app.example',
    ]);
  });
});
