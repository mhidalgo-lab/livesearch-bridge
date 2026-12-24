// SPDX-License-Identifier: Apache-2.0
// Property-based tests of the configuration readers of the command line (docs/dev/testing.md "Fuzzing"): the stdio
// environment, the YAML file and the `serve` environment. A reader answers a usable configuration or a `ConfigError`,
// and no message or warning repeats a secret.
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import {
  anyJson,
  anyText,
  FOREIGN_HOSTS,
  FUZZ_TIMEOUT_MS,
  runs,
} from '../../../packages/core/test/harness/fuzz.ts';
import { ConfigError, ENV_KEYS, loadConfig, parseConfigFile } from '../src/config.ts';
import { loadServeConfig, SERVE_ENV_KEYS } from '../src/serve-config.ts';

vi.setConfig({ testTimeout: FUZZ_TIMEOUT_MS });

const CANARY = 'CANARY-SECRET-7311';
const KEY = Buffer.alloc(32, 7).toString('base64');
const BASE = { LB_ENVIRONMENT_ID: 'lb-test-0000-env', LB_API_KEY: CANARY };

/** Nothing outside the process: no file, no keychain, warnings collected. */
const sandbox = () => {
  const warnings: string[] = [];
  return {
    warnings,
    options: {
      warn: (m: string) => void warnings.push(m),
      readKey: () => {
        throw new Error('no such file');
      },
      runCommand: () => ({ status: 1, stdout: '' }) as never,
    },
  };
};

const value = fc.oneof(
  anyText(),
  fc.constantFrom(
    '0',
    '1',
    '20',
    '1e3',
    '-1',
    'on',
    'off',
    'true',
    'sandbox',
    'optimizer',
    'core,search',
    '*',
    'na1',
    'https://shop.example.com',
    'http://127.0.0.1:1/graphql',
    '{url_key}.html',
    'a=b,c=d',
  ),
  fc.constantFrom(...FOREIGN_HOSTS).map((h) => `https://${h}/`),
);

/** Runs a reader; a failure must be a `ConfigError`, and nothing it says may hold the secret. */
function attempt<T>(load: () => T, warnings: readonly string[] = []): T | undefined {
  try {
    return load();
  } catch (error) {
    expect(error, String((error as Error).stack)).toBeInstanceOf(ConfigError);
    expect((error as Error).message).not.toContain(CANARY);
    return undefined;
  } finally {
    expect(warnings.join('\n')).not.toContain(CANARY);
  }
}

describe('configuration readers', () => {
  it('any stdio environment', () => {
    const keys = ENV_KEYS.filter((k) => k !== 'LB_CONFIG');
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...keys), value, { maxKeys: 4, noNullPrototype: true }),
        fc.option(fc.constantFrom('LB_ADMIN_API_KEY', 'LB_OTLP_HEADERS'), { nil: undefined }),
        (some, secret) => {
          const { warnings, options } = sandbox();
          const env = { ...BASE, ...some, ...(secret === undefined ? {} : { [secret]: CANARY }) };
          const c = attempt(() => loadConfig(env, () => '', options), warnings);
          if (c?.kind !== 'ready') return;
          expect(JSON.stringify(c)).not.toContain(CANARY);
          for (const s of c.scopes)
            if ('storefront' in s && s.storefront)
              expect(s.storefront.url).toMatch(
                /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]?)/,
              );
        },
      ),
      runs(500),
    );
  });

  it('any YAML text or document', () => {
    const scopeKey = fc.constantFrom(
      'environmentId',
      'apiKey',
      'apiKeyKeychain',
      'environment',
      'api',
      'websiteCode',
      'customerGroup',
      'customerGroupNames',
      'storefrontUrl',
      'storefrontProductPath',
      'admin',
      'optimizer',
      '__proto__',
      'x',
    );
    const scope = fc.dictionary(scopeKey, fc.oneof(anyJson(2), value), { maxKeys: 3, noNullPrototype: true });
    const doc = fc.record(
      {
        defaults: fc.oneof(
          {
            weight: 4,
            arbitrary: scope.map((s) => ({
              environmentId: 'lb-test-0000-env',
              apiKey: `\${LB_API_KEY}`,
              ...s,
            })),
          },
          { weight: 1, arbitrary: anyJson(1) },
        ),
        scopes: fc.oneof(
          {
            weight: 4,
            arbitrary: fc.dictionary(fc.oneof(fc.constantFrom('guest', '__proto__'), anyText(8)), scope, {
              minKeys: 1,
              maxKeys: 2,
              noNullPrototype: true,
            }),
          },
          { weight: 1, arbitrary: anyJson(2) },
        ),
        defaultScope: fc.oneof(fc.constant('guest'), anyJson(1)),
        tools: fc.oneof(fc.constant(['whoami']), anyJson(1)),
        groups: anyJson(1),
        callBudget: anyJson(1),
      },
      { requiredKeys: ['scopes'] },
    );
    const yaml = fc.oneof(
      { weight: 4, arbitrary: doc.map((d) => stringify(d)) },
      { weight: 1, arbitrary: anyText(120) },
      {
        weight: 1,
        arbitrary: fc.constantFrom(
          'a: &a [*a]',
          'a: !!binary x',
          '? [a]\n: b',
          'scopes: {? {a: 1} : {}}',
          '<<: {a: 1}',
          '---\n---\n',
          '%YAML 9',
        ),
      },
    );
    fc.assert(
      fc.property(yaml, (text) => {
        const { warnings, options } = sandbox();
        const c = attempt(() => parseConfigFile(text, BASE, options), warnings);
        if (c === undefined) return;
        expect(c.scopes.length).toBeGreaterThan(0);
        expect(c.scopes.map((s) => s.name)).toContain(c.defaultScope);
        expect(JSON.stringify(c)).not.toContain(CANARY);
      }),
      runs(500),
    );
  });

  it('a key written into the YAML file is refused without repeating it', () => {
    const where = fc.constantFrom(
      'apiKey',
      'apiKeyKeychain',
      'environment',
      'api',
      'customerGroup',
      'storefrontUrl',
    );
    fc.assert(
      fc.property(where, fc.boolean(), (name, inDefaults) => {
        const scope = { environmentId: 'lb-test-0000-env', apiKey: `\${LB_API_KEY}`, [name]: `${CANARY} x` };
        const { warnings, options } = sandbox();
        attempt(
          () =>
            parseConfigFile(
              stringify(inDefaults ? { defaults: scope, scopes: { a: {} } } : { scopes: { a: scope } }),
              BASE,
              options,
            ),
          warnings,
        );
      }),
      runs(50),
    );
  });

  it('any serve environment', () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...SERVE_ENV_KEYS), value, { maxKeys: 4, noNullPrototype: true }),
        fc.option(fc.constantFrom('LB_MASTER_KEY', 'LB_OTLP_HEADERS', 'LB_GOOGLE_CLIENT_SECRET'), {
          nil: undefined,
        }),
        (some, secret) => {
          const env = { LB_MASTER_KEY: KEY, ...some, ...(secret === undefined ? {} : { [secret]: CANARY }) };
          const c = attempt(() =>
            loadServeConfig(
              env,
              () => KEY,
              () => 0o600,
            ),
          );
          if (c === undefined) return;
          expect(c.port).toBeGreaterThanOrEqual(0);
          expect(c.port).toBeLessThanOrEqual(65_535);
          expect(c.allowedHosts.length).toBeGreaterThan(0);
          expect(c.limits.callBudget).toBeLessThanOrEqual(100);
          for (const k of c.masterKeys) expect(k).toHaveLength(32);
        },
      ),
      runs(500),
    );
  });
});
