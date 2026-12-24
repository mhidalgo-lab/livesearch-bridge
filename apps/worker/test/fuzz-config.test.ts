// SPDX-License-Identifier: Apache-2.0
// Property-based tests of the Worker's configuration (docs/dev/testing.md "Fuzzing").
import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { anyJson, anyText, FUZZ_TIMEOUT_MS, runs } from '../../../packages/core/test/harness/fuzz.ts';
import { ConfigError, loadWorkerConfig, settingsOf, WORKER_ENV_KEYS } from '../src/config.ts';
import { randomKey } from './keys.ts';

vi.setConfig({ testTimeout: FUZZ_TIMEOUT_MS });

const CANARY = 'CANARY-SECRET-7311';
const SECRETS = ['LB_MASTER_KEY', 'LB_BOOTSTRAP_SECRET', 'LB_OTLP_HEADERS', 'LB_GOOGLE_CLIENT_SECRET'];

it('any environment loads within the plan or fails naming the setting, never a secret', () => {
  const key = randomKey();
  const value = fc.oneof(
    anyText(),
    anyJson(1),
    fc.constantFrom(
      '0',
      '1',
      '5',
      '8',
      '1e3',
      '-1',
      '0x10',
      'on',
      'off',
      'true',
      'paid',
      'free',
      'https://otel.example.com/v1',
      'example.com',
    ),
  );
  const env = fc.record({
    some: fc.dictionary(fc.constantFrom(...WORKER_ENV_KEYS), value, { maxKeys: 4, noNullPrototype: true }),
    secret: fc.option(fc.constantFrom(...SECRETS), { nil: undefined }),
    other: fc.option(anyText(12), { nil: undefined }),
  });
  fc.assert(
    fc.property(env, ({ some, secret, other }) => {
      try {
        const c = loadWorkerConfig(
          settingsOf({
            LB_MASTER_KEY: key,
            ...some,
            ...(secret === undefined ? {} : { [secret]: CANARY }),
            ...(other === undefined ? {} : { [other]: 'x' }),
          }),
        );
        expect(c.limits.callBudget).toBeLessThanOrEqual(c.plan.callBudget);
        expect(c.limits.requestTimeoutMs).toBeLessThanOrEqual(c.plan.upstreamTimeoutMs);
        expect(c.concurrency).toBeLessThanOrEqual(c.plan.concurrency);
        for (const k of c.masterKeys) expect(k).toHaveLength(32);
      } catch (error) {
        expect(error, String(error)).toBeInstanceOf(ConfigError);
        expect((error as Error).message).not.toContain(CANARY);
      }
    }),
    runs(2000),
  );
});
