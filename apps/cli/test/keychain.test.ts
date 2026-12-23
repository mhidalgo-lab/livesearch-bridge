// SPDX-License-Identifier: Apache-2.0
// The OS keychain (ADR-0024), through an injected command runner: how each platform's tool is called, what happens
// when it cannot answer, and which of keychain and environment wins.
import { describe, expect, it } from 'vitest';
import { ConfigError, type LoadedConfig, loadConfig } from '../src/config.ts';
import {
  type CommandResult,
  type CommandRunner,
  readKeychain,
  systemRunner,
  WINDOWS_NAME_VARIABLE,
  WINDOWS_SCRIPT,
} from '../src/keychain.ts';

const FROM_KEYCHAIN = 'lb-test-keychain-key-0001';
const FROM_ENV = 'lb-test-public-api-key-0001';
const ADMIN = 'lb-test-admin-key-0001';
const BASE = { LB_ENVIRONMENT_ID: 'lb-test-0000-env' };

interface Call {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

/** A runner that answers from `entries` (by the entry name it is asked for) and records every call. */
function fake(entries: Record<string, string | CommandResult>) {
  const calls: Call[] = [];
  const run: CommandRunner = (command, args, options) => {
    calls.push({ command, args, env: options.env });
    const name =
      options.env[WINDOWS_NAME_VARIABLE] ??
      (args.includes('-a') ? args[args.indexOf('-a') + 1] : args[args.length - 1]);
    const found = entries[name as string];
    if (found === undefined) return { status: args.includes('-a') ? 44 : 1, stdout: '' };
    return typeof found === 'string' ? { status: 0, stdout: `${found}\n` } : found;
  };
  return { run, calls };
}

function load(
  env: Record<string, string>,
  run: CommandRunner,
  extra: { file?: string; warnings?: string[]; platform?: NodeJS.Platform } = {},
): LoadedConfig {
  return loadConfig(env, () => extra.file ?? '', {
    runCommand: run,
    platform: extra.platform ?? 'linux',
    warn: (m) => extra.warnings?.push(m),
    readKey: () => ({ text: PEM, mode: 0o100600 }),
  });
}

// A syntactically valid PKCS#8 block: these tests load configuration and never sign with it.
const LABEL = ['PRIVATE', 'KEY'].join(' ');
const PEM = `-----BEGIN ${LABEL}-----\n${Buffer.alloc(64, 1).toString('base64')}\n-----END ${LABEL}-----\n`;

function apiKeyOf(config: LoadedConfig, scope = 'default'): string | undefined {
  if (config.kind !== 'ready') throw new Error('expected ready');
  const found = config.scopes.find((s) => s.name === scope);
  return found === undefined || found.api === 'optimizer' ? undefined : found.apiKey?.reveal();
}

describe('readKeychain', () => {
  it('runs each platform tool by absolute path with an argument array', () => {
    for (const [platform, command, args] of [
      ['linux', '/usr/bin/secret-tool', ['lookup', 'service', 'livesearch-bridge', 'account', 'shop']],
      [
        'darwin',
        '/usr/bin/security',
        ['find-generic-password', '-s', 'livesearch-bridge', '-a', 'shop', '-w'],
      ],
    ] as const) {
      const { run, calls } = fake({ shop: FROM_KEYCHAIN });
      expect(readKeychain('shop', { platform, run, env: {} })).toEqual({ ok: true, value: FROM_KEYCHAIN });
      expect(calls).toEqual([{ command, args, env: {} }]);
    }
  });

  it('passes the name to PowerShell in a variable, never in the script', () => {
    const { run, calls } = fake({ 'shop.prod': FROM_KEYCHAIN });
    const result = readKeychain('shop.prod', { platform: 'win32', run, env: { SystemRoot: 'D:\\Win' } });
    expect(result).toEqual({ ok: true, value: FROM_KEYCHAIN });
    expect(calls[0]?.command).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(calls[0]?.args).toEqual(['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT]);
    expect(WINDOWS_SCRIPT).not.toContain('shop.prod');
    expect(calls[0]?.env[WINDOWS_NAME_VARIABLE]).toBe('shop.prod');
  });

  it('leaves our own settings out of the environment of the tool', () => {
    const { run, calls } = fake({ shop: FROM_KEYCHAIN });
    readKeychain('shop', {
      platform: 'linux',
      run,
      env: { LB_API_KEY: FROM_ENV, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', HOME: undefined },
    });
    expect(calls[0]?.env).toEqual({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' });
  });

  it('names why it could not read, and tries the next path when the tool is not there', () => {
    const answer = (result: CommandResult) =>
      readKeychain('shop', { platform: 'linux', run: () => result, env: {} });
    expect(answer({ status: 1, stdout: '' })).toEqual({ ok: false, problem: 'not-found' });
    expect(answer({ status: 0, stdout: '\n' })).toEqual({ ok: false, problem: 'not-found' });
    expect(answer({ status: 2, stdout: 'x' })).toEqual({ ok: false, problem: 'failed' });
    expect(answer({ status: null, stdout: '', error: 'timeout' })).toEqual({ ok: false, problem: 'timeout' });
    expect(answer({ status: null, stdout: '', error: 'missing' })).toEqual({ ok: false, problem: 'no-tool' });
    expect(readKeychain('shop', { platform: 'aix', run: fake({}).run, env: {} })).toEqual({
      ok: false,
      problem: 'unsupported',
    });
  });

  it('the real runner uses no shell and enforces the time limit and the output cap', () => {
    const options = { env: {}, timeoutMs: 10_000, maxBytes: 64 };
    const node = (script: string) => ['-e', script];
    expect(systemRunner(process.execPath, node('process.exit(3)'), options).status).toBe(3);
    expect(
      systemRunner(process.execPath, [...node('process.stdout.write(process.argv[1])'), '$(id);x'], options)
        .stdout,
    ).toBe('$(id);x');
    expect(systemRunner(process.execPath, node('process.stdout.write("x".repeat(1000))'), options)).toEqual(
      expect.objectContaining({ error: 'too-large', stdout: '' }),
    );
    expect(
      systemRunner(process.execPath, node('setTimeout(() => {}, 60000)'), { ...options, timeoutMs: 100 })
        .error,
    ).toBe('timeout');
    expect(systemRunner('/nowhere/secret-tool', [], options).error).toBe('missing');
  });
});

describe('the keychain in the configuration', () => {
  it('is not touched unless a setting names an entry', () => {
    const { run, calls } = fake({});
    const config = load({ ...BASE, LB_API_KEY: FROM_ENV }, run);
    expect(calls).toEqual([]);
    expect(config.kind === 'ready' && config.keySources).toEqual([
      { scope: 'default', key: 'API key', source: 'environment (LB_API_KEY)' },
    ]);
  });

  it('wins over the environment, which is reported', () => {
    const warnings: string[] = [];
    const { run } = fake({ shop: FROM_KEYCHAIN });
    const config = load({ ...BASE, LB_API_KEY_KEYCHAIN: 'shop', LB_API_KEY: FROM_ENV }, run, { warnings });
    expect(apiKeyOf(config)).toBe(FROM_KEYCHAIN);
    expect(warnings).toEqual([expect.stringMatching(/LB_API_KEY is set but not used/)]);
    expect(JSON.stringify([config, warnings])).not.toContain(FROM_KEYCHAIN);
  });

  it('falls back to the environment when the entry cannot be read', () => {
    const warnings: string[] = [];
    const config = load({ ...BASE, LB_API_KEY_KEYCHAIN: 'shop', LB_API_KEY: FROM_ENV }, fake({}).run, {
      warnings,
    });
    expect(apiKeyOf(config)).toBe(FROM_ENV);
    expect(warnings.join()).toMatch(/keychain entry "shop": no such entry.*Using LB_API_KEY/);
    expect(config.kind === 'ready' && config.keySources?.[0]?.source).toMatch(
      /environment \(LB_API_KEY\), because of the keychain entry "shop"/,
    );
  });

  it('with neither, starts in setup mode saying why', () => {
    expect(load({ ...BASE, LB_API_KEY_KEYCHAIN: 'shop' }, fake({}).run)).toMatchObject({
      kind: 'setup',
      missing: ['LB_API_KEY (keychain entry "shop": no such entry, or the keychain cannot be reached)'],
    });
  });

  it('refuses an entry name that could be an option or a script, without running anything', () => {
    for (const name of ['-w', 'a b', "a'; exit", '$(id)', 'x'.repeat(129)]) {
      const { run, calls } = fake({});
      expect(() => load({ ...BASE, LB_API_KEY_KEYCHAIN: name }, run)).toThrow(/entry name/);
      expect(calls).toEqual([]);
    }
  });

  it('refuses a stored value that is no API key, without showing it', () => {
    const { run } = fake({ shop: 'two words here' });
    const attempt = () => load({ ...BASE, LB_API_KEY_KEYCHAIN: 'shop' }, run);
    expect(attempt).toThrow(ConfigError);
    expect(attempt).toThrow(/does not look like an API key/);
    expect(attempt).not.toThrow(/two words/);
  });

  it('reads the admin API key the same way, and fails when half of the credential is missing', () => {
    const env = {
      ...BASE,
      LB_API_KEY: FROM_ENV,
      LB_ADMIN_API_KEY_KEYCHAIN: 'shop-admin',
      LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem',
    };
    const config = load(env, fake({ 'shop-admin': ADMIN }).run);
    if (config.kind !== 'ready' || config.scopes[0]?.api === 'optimizer') throw new Error('expected ready');
    expect(config.scopes[0]?.admin?.apiKey.reveal()).toBe(ADMIN);
    expect(config.keySources?.[1]).toEqual({
      scope: 'default',
      key: 'admin API key',
      source: 'keychain (entry "shop-admin")',
    });
    expect(() => load(env, fake({}).run)).toThrow(/LB_ADMIN_API_KEY is not set to fall back/);
    expect(load({ ...env, LB_ADMIN_API_KEY: ADMIN }, fake({}).run).kind).toBe('ready');
  });

  it('does not apply to an optimizer scope', () => {
    expect(() =>
      load(
        {
          LB_API: 'optimizer',
          LB_OPTIMIZER_TENANT_ID: 'lb-tenant-01',
          LB_OPTIMIZER_VIEW_ID: 'lb-view-all',
          LB_API_KEY_KEYCHAIN: 'shop',
        },
        fake({}).run,
      ),
    ).toThrow(/LB_API_KEY_KEYCHAIN do not apply/);
  });
});

describe('the keychain in LB_CONFIG', () => {
  const env = { LB_CONFIG: '/c.yaml' };
  const file = `
defaults:
  environmentId: lb-test-0000-env
  apiKeyKeychain: shop
scopes:
  guest: {}
  wholesale:
    customerGroup: 2
  other:
    apiKey: \${OTHER_KEY}
  admin:
    admin:
      apiKeyKeychain: shop-admin
      privateKeyFile: /k.pem
`;

  it('reads each entry once; a scope that names its own key replaces the default', () => {
    const { run, calls } = fake({ shop: FROM_KEYCHAIN, 'shop-admin': ADMIN });
    const config = load({ ...env, OTHER_KEY: FROM_ENV }, run, { file });
    expect(apiKeyOf(config, 'guest')).toBe(FROM_KEYCHAIN);
    expect(apiKeyOf(config, 'wholesale')).toBe(FROM_KEYCHAIN);
    expect(apiKeyOf(config, 'other')).toBe(FROM_ENV);
    expect(calls).toHaveLength(2);
    expect(config.kind === 'ready' && config.keySources).toContainEqual({
      scope: 'admin',
      key: 'admin API key',
      source: 'keychain (entry "shop-admin")',
    });
  });

  it('falls back to the reference, and fails without one', () => {
    const one = (body: string) =>
      `scopes:\n  main:\n    environmentId: lb-test-0000-env\n    apiKeyKeychain: shop\n${body}`;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
    const both = one('    apiKey: ${LB_API_KEY}\n');
    expect(apiKeyOf(load({ ...env, LB_API_KEY: FROM_ENV }, fake({}).run, { file: both }), 'main')).toBe(
      FROM_ENV,
    );
    expect(apiKeyOf(load(env, fake({ shop: FROM_KEYCHAIN }).run, { file: both }), 'main')).toBe(
      FROM_KEYCHAIN,
    );
    expect(() => load(env, fake({}).run, { file: both })).toThrow(/refers to LB_API_KEY, which is not set/);
    expect(() => load(env, fake({}).run, { file: one('') })).toThrow(/names no environment variable/);
  });

  it('refuses the environment setting next to a file', () => {
    expect(() => load({ ...env, LB_API_KEY_KEYCHAIN: 'shop' }, fake({}).run, { file })).toThrow(
      /LB_API_KEY_KEYCHAIN does not apply with LB_CONFIG/,
    );
  });
});
