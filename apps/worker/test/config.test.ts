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
    expect(c.limits.callBudget).toBe(8);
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
    expect(() => loadWorkerConfig(base({ LB_CALL_BUDGET: '9' }))).toThrow(/LB_CALL_BUDGET/);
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
    // 256 bits as base64url is 43 characters; shorter secrets are refused.
    expect(() => loadWorkerConfig(base({ LB_BOOTSTRAP_SECRET: 'x'.repeat(42) }))).toThrow(/43 characters/);
    const secret = 'y'.repeat(43);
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

  it('writes numbers and booleans from wrangler vars as text, and refuses arrays and objects by name', () => {
    expect(
      settingsOf({ LB_CALL_BUDGET: 7, LB_CACHE: false, LB_PLAN: 'free', LB_LOG_LEVEL: undefined }),
    ).toEqual({
      LB_CALL_BUDGET: '7',
      LB_CACHE: 'false',
      LB_PLAN: 'free',
      LB_LOG_LEVEL: undefined,
    });
    // The values reach the configuration, not "unset".
    const c = loadWorkerConfig(
      settingsOf({ LB_MASTER_KEY: randomKey(), LB_CALL_BUDGET: 7, LB_CONCURRENCY: 2 }),
    );
    expect(c.limits.callBudget).toBe(7);
    expect(c.concurrency).toBe(2);
    // A boolean becomes the text "false"; a setting that takes other words says so, naming itself.
    expect(() => loadWorkerConfig(settingsOf({ LB_MASTER_KEY: randomKey(), LB_CACHE: false }))).toThrow(
      /LB_CACHE/,
    );
    for (const bad of [['a', 'b'], { nested: 'canary-value-33' }]) {
      try {
        settingsOf({ LB_ALLOWED_HOSTS: bad });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as Error).message).toContain('LB_ALLOWED_HOSTS');
        expect((error as Error).message).not.toContain('canary');
      }
    }
    // Bindings (objects) that are not LB_ settings stay ignored.
    expect(Object.keys(settingsOf({ DB: {}, RATE_LIMIT_TOKEN: { limit: () => 1 } }))).toEqual([]);
  });

  it('sizes the response cache from the plan and lets LB_CACHE_MAX_BYTES only lower it', () => {
    expect(loadWorkerConfig(base()).cacheMaxBytes).toBe(16 * 1024 * 1024);
    expect(loadWorkerConfig(base({ LB_PLAN: 'paid' })).cacheMaxBytes).toBe(32 * 1024 * 1024);
    expect(loadWorkerConfig(base({ LB_CACHE_MAX_BYTES: '4194304' })).cacheMaxBytes).toBe(4_194_304);
    expect(() => loadWorkerConfig(base({ LB_CACHE_MAX_BYTES: String(17 * 1024 * 1024) }))).toThrow(
      /LB_CACHE_MAX_BYTES/,
    );
    expect(() => loadWorkerConfig(base({ LB_CACHE_MAX_BYTES: '100' }))).toThrow(/LB_CACHE_MAX_BYTES/);
  });
});

describe('worker sign-in settings (ADR-0017)', () => {
  it('is off by default and reads the same names as serve', () => {
    expect(loadWorkerConfig(base()).identity).toBeUndefined();
    const c = loadWorkerConfig(
      base({
        LB_PUBLIC_URL: 'https://bridge.example.com',
        LB_GOOGLE_CLIENT_ID: 'id',
        LB_GOOGLE_CLIENT_SECRET: 'secret',
        LB_LOGIN_ALLOW_DOMAINS: 'example.com',
        LB_PANEL_TOKEN_SIGNIN: 'on',
      }),
    );
    expect(c.identity?.providers.map((p) => p.kind)).toEqual(['google']);
    expect(c.identity?.tokenSignIn).toBe(true);
  });

  it('accepts the public URL host next to LB_ALLOWED_HOSTS, like serve', () => {
    const sso = {
      LB_PUBLIC_URL: 'https://Bridge.Example.com',
      LB_GOOGLE_CLIENT_ID: 'id',
      LB_GOOGLE_CLIENT_SECRET: 'secret',
      LB_LOGIN_ALLOW_DOMAINS: 'example.com',
    };
    expect(loadWorkerConfig(base({ ...sso, LB_ALLOWED_HOSTS: 'other.example' })).allowedHosts).toEqual([
      'other.example',
      'bridge.example.com',
    ]);
    // Already listed: not repeated. Not set: every host stays accepted.
    expect(loadWorkerConfig(base({ ...sso, LB_ALLOWED_HOSTS: 'bridge.example.com' })).allowedHosts).toEqual([
      'bridge.example.com',
    ]);
    expect(loadWorkerConfig(base(sso)).allowedHosts).toBeUndefined();
  });

  it('has no _FILE form for a secret and names the setting that is wrong', () => {
    expect(() => loadWorkerConfig(base({ LB_GITHUB_CLIENT_SECRET_FILE: '/x' }))).toThrow(/Unknown setting/);
    expect(() => loadWorkerConfig(base({ LB_GITHUB_CLIENT_ID: 'only-id' }))).toThrow(/LB_GITHUB/);
  });
});
