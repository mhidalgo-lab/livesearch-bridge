// SPDX-License-Identifier: Apache-2.0
import {
  type CommerceScope,
  createBudget,
  DEFAULT_LIMITS,
  type FetchLike,
  LimiterPool,
  type Limits,
  type OptimizerScope,
  type ResponseCache,
  ScopeSet,
  Secret,
  type StoreScope,
  silentLogger,
  systemClock,
  type ToolContext,
  webCryptoRandom,
} from '../../src/index.ts';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE, FAKE_TENANT_ID, FAKE_VIEW_ID } from './catalog.ts';

export * from './catalog.ts';
export * from './fake-livesearch.ts';

export function testScope(overrides: Partial<CommerceScope> = {}): CommerceScope {
  return {
    name: 'default',
    environmentId: FAKE_ENVIRONMENT_ID,
    environment: 'production',
    api: 'catalog-service',
    ...FAKE_STORE,
    customerGroup: '0',
    apiKey: new Secret(FAKE_API_KEY),
    credentialId: 'scope:default',
    ...overrides,
  };
}

export function testOptimizerScope(overrides: Partial<OptimizerScope> = {}): OptimizerScope {
  return {
    name: 'view',
    environment: 'production',
    api: 'optimizer',
    region: 'na1',
    tenantId: FAKE_TENANT_ID,
    viewId: FAKE_VIEW_ID,
    credentialId: 'scope:view',
    ...overrides,
  };
}

export interface TestContextOptions {
  readonly fetch: FetchLike;
  readonly scopes?: readonly StoreScope[];
  readonly limits?: Partial<Limits>;
  readonly grantedTools?: readonly string[];
  /** A response cache shared by the contexts of one test; default: none (every call goes upstream). */
  readonly responseCache?: ResponseCache;
}

/** A context like the stdio host builds, with a fresh cache per test. */
export function testContext(options: TestContextOptions): ToolContext {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  return {
    requestId: '0123456789abcdef',
    clock: systemClock,
    random: webCryptoRandom,
    logger: silentLogger,
    budget: createBudget(limits.callBudget),
    limits,
    scopes: new ScopeSet(
      options.scopes ?? [
        testScope(),
        testScope({ name: 'wholesale', customerGroup: '2', credentialId: 'scope:wholesale' }),
      ],
    ),
    services: {
      fetch: options.fetch,
      limiters: new LimiterPool(5),
      ...(options.responseCache === undefined ? {} : { responseCache: options.responseCache }),
    },
    grantedTools: options.grantedTools ?? [],
  };
}
