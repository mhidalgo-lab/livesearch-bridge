// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.ts';
import { loadServeConfig } from '../src/serve-config.ts';

const KEY = Buffer.alloc(32, 7).toString('base64');
const KEY2 = Buffer.alloc(32, 9).toString('base64url');
const base = { LB_MASTER_KEY: KEY };

describe('loadServeConfig', () => {
  it('applies the ADR-0015 defaults', () => {
    const c = loadServeConfig(base);
    expect(c).toMatchObject({
      host: '127.0.0.1',
      port: 8787,
      dbPath: './livesearch-bridge.db',
      allowedHosts: ['localhost:8787', '127.0.0.1:8787', '[::1]:8787'],
      defaultHosts: true,
      allowedOrigins: [],
      trustProxy: false,
      auditRetentionDays: 90,
      rateLimitPerMinute: 120,
      credentialRateLimitPerMinute: 600,
      cache: true,
      concurrency: 5,
      logLevel: 'info',
    });
    expect(c.limits.callBudget).toBe(100);
    expect(c.masterKeys).toHaveLength(1);
  });

  it('lets LB_CALL_BUDGET lower the server ceiling but never raise it past the core hard limit', () => {
    expect(loadServeConfig({ ...base, LB_CALL_BUDGET: '30' }).limits.callBudget).toBe(30);
    expect(() => loadServeConfig({ ...base, LB_CALL_BUDGET: '101' })).toThrow(ConfigError);
  });

  it('flags a master key file that group or other can read (POSIX modes only)', () => {
    const env = { LB_MASTER_KEY_FILE: '/run/secrets/key' };
    const read = () => KEY;
    expect(loadServeConfig(env, read, () => 0o644).masterKeyFileOpen).toBe(true);
    expect(loadServeConfig(env, read, () => 0o640).masterKeyFileOpen).toBe(true);
    expect(loadServeConfig(env, read, () => 0o600).masterKeyFileOpen).toBe(false);
    expect(loadServeConfig(env, read, () => undefined).masterKeyFileOpen).toBe(false);
    expect(loadServeConfig(base).masterKeyFileOpen).toBe(false);
  });

  it('reads every setting', () => {
    const c = loadServeConfig({
      ...base,
      LB_SERVE_HOST: '0.0.0.0',
      LB_SERVE_PORT: '9000',
      LB_DB_PATH: '/data/lb.db',
      LB_SERVE_ALLOWED_HOSTS: 'Search.Example.com, [::1]:9000',
      LB_SERVE_ALLOWED_ORIGINS: 'https://app.example,http://localhost:3000',
      LB_TRUST_PROXY: 'TRUE',
      LB_AUDIT_RETENTION_DAYS: '30',
      LB_RATE_LIMIT_PER_MINUTE: '60',
      LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE: '300',
      LB_CACHE: 'off',
      LB_CALL_BUDGET: '10',
      LB_CONCURRENCY: '3',
      LB_LOG_LEVEL: 'warn',
    });
    expect(c).toMatchObject({
      host: '0.0.0.0',
      port: 9000,
      dbPath: '/data/lb.db',
      allowedHosts: ['search.example.com', '[::1]:9000'],
      defaultHosts: false,
      allowedOrigins: ['https://app.example', 'http://localhost:3000'],
      trustProxy: true,
      auditRetentionDays: 30,
      rateLimitPerMinute: 60,
      credentialRateLimitPerMinute: 300,
      cache: false,
      concurrency: 3,
      logLevel: 'warn',
    });
    expect(c.limits.callBudget).toBe(10);
  });

  it('refuses unknown LB_* names and stdio scope settings, ignores live-suite names', () => {
    expect(() => loadServeConfig({ ...base, LB_SERVE_PROT: '1' })).toThrow(/Unknown setting LB_SERVE_PROT/);
    expect(() => loadServeConfig({ ...base, LB_API_KEY: 'x'.repeat(20) })).toThrow(
      /Unknown setting LB_API_KEY/,
    );
    expect(() => loadServeConfig({ ...base, LB_LIVE_KEY: 'x' })).not.toThrow();
  });

  it('needs exactly one master key source and never shows key material', () => {
    expect(() => loadServeConfig({})).toThrow(/master key is required/);
    expect(() => loadServeConfig({ LB_MASTER_KEY: KEY, LB_MASTER_KEY_FILE: '/k' })).toThrow(/not both/);
    const secret = 'not-a-valid-key-SECRETVALUE';
    try {
      loadServeConfig({ LB_MASTER_KEY: secret });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/LB_MASTER_KEY: Master key 1/);
      expect((e as Error).message).not.toContain('SECRETVALUE');
    }
    expect(() => loadServeConfig({ LB_MASTER_KEY: Buffer.alloc(16).toString('base64') })).toThrow(/32 bytes/);
  });

  it('reads the master keys from a file, several at once', () => {
    const c = loadServeConfig({ LB_MASTER_KEY_FILE: '/run/secrets/k' }, (p) => {
      expect(p).toBe('/run/secrets/k');
      return `${KEY}\n${KEY2}\n`;
    });
    expect(c.masterKeys).toHaveLength(2);
    expect(() =>
      loadServeConfig({ LB_MASTER_KEY_FILE: '/nope' }, () => {
        throw new Error('ENOENT /nope SECRETPATHTEXT');
      }),
    ).toThrow(/cannot be read/);
    try {
      loadServeConfig({ LB_MASTER_KEY_FILE: '/f' }, () => 'garbage-SECRETFILEBODY');
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toMatch(/^LB_MASTER_KEY_FILE: /);
      expect((e as Error).message).not.toContain('SECRETFILEBODY');
    }
  });

  it('validates numbers, hosts and origins', () => {
    for (const bad of [
      { LB_SERVE_PORT: '0' },
      { LB_SERVE_PORT: '70000' },
      { LB_SERVE_PORT: 'abc' },
      { LB_AUDIT_RETENTION_DAYS: '0' },
      { LB_RATE_LIMIT_PER_MINUTE: '0' },
      { LB_TRUST_PROXY: 'maybe' },
      { LB_SERVE_HOST: 'a b' },
      { LB_SERVE_ALLOWED_HOSTS: '*.example.com' },
      { LB_SERVE_ALLOWED_HOSTS: 'https://x.example' },
      { LB_SERVE_ALLOWED_ORIGINS: 'https://app.example/' },
      { LB_SERVE_ALLOWED_ORIGINS: 'app.example' },
      { LB_SERVE_ALLOWED_ORIGINS: 'ftp://app.example' },
      { LB_CALL_BUDGET: '101' },
      { LB_CACHE: 'maybe' },
      { LB_TEST_ENDPOINT: 'https://example.com/graphql' },
    ]) {
      expect(() => loadServeConfig({ ...base, ...bad }), JSON.stringify(bad)).toThrow(ConfigError);
    }
  });
});

describe('sign-in settings (ADR-0017)', () => {
  const github = {
    ...base,
    LB_PUBLIC_URL: 'https://bridge.example.com',
    LB_GITHUB_CLIENT_ID: 'id',
    LB_GITHUB_CLIENT_SECRET: 'secret',
  };

  it('is off without a provider, and on with one, accepting the public host', () => {
    expect(loadServeConfig(base).identity).toBeUndefined();
    const c = loadServeConfig(github);
    expect(c.identity?.providers.map((p) => p.kind)).toEqual(['github']);
    expect(c.allowedHosts).toContain('bridge.example.com');
    expect(c.defaultHosts).toBe(true);
  });

  it('reads a client secret from a file, never both, and flags an open file', () => {
    const { LB_GITHUB_CLIENT_SECRET: _drop, ...rest } = github;
    const env = { ...rest, LB_GITHUB_CLIENT_SECRET_FILE: '/run/secrets/gh' };
    const c = loadServeConfig(
      env,
      () => 'from-file',
      () => 0o644,
    );
    expect(c.identity?.providers).toHaveLength(1);
    expect(c.identitySecretFileOpen).toBe(true);
    expect(
      loadServeConfig(
        env,
        () => 'from-file',
        () => 0o600,
      ).identitySecretFileOpen,
    ).toBe(false);
    expect(() => loadServeConfig({ ...github, LB_GITHUB_CLIENT_SECRET_FILE: '/x' }, () => 'v')).toThrow(
      /not both/,
    );
    expect(() =>
      loadServeConfig(env, () => {
        throw new Error('no');
      }),
    ).toThrow(/LB_GITHUB_CLIENT_SECRET_FILE/);
  });

  it('names the setting when the configuration is wrong, never a value', () => {
    expect(() => loadServeConfig({ ...base, LB_LOGIN_ALLOW_EMAILS: 'a@example.com' })).toThrow(ConfigError);
    expect(() => loadServeConfig({ ...github, LB_LOGIN_AUTO_PROVISION: 'member' })).toThrow(
      /LB_LOGIN_AUTO_PROVISION/,
    );
    expect(() => loadServeConfig({ ...github, LB_PUBLIC_URL: 'http://bridge.example.com' })).toThrow(
      /LB_PUBLIC_URL/,
    );
  });
});
