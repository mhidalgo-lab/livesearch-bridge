// SPDX-License-Identifier: Apache-2.0
import {
  type AdminCredential,
  type AdminTokenCache,
  type Clock,
  type CommerceScope,
  createBudget,
  DEFAULT_LIMITS,
  type FetchLike,
  LimiterPool,
  type Limits,
  type MonitorHost,
  type OptimizerScope,
  type ResponseCache,
  ScopeSet,
  Secret,
  type StoreScope,
  silentLogger,
  systemClock,
  type ToolContext,
  type WriteHost,
  webCryptoRandom,
} from '../../src/index.ts';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE, FAKE_TENANT_ID, FAKE_VIEW_ID } from './catalog.ts';
import { adminTestKeys, FAKE_ADMIN_API_KEY } from './fake-admin.ts';
import { FakeLiveSearch } from './fake-livesearch.ts';

export * from './catalog.ts';
export * from './fake-admin.ts';
export * from './fake-livesearch.ts';
export * from './memory-changes.ts';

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

/** A scope with an admin credential for the fake admin API (the key pair is generated per test process). */
export async function testAdminScope(
  overrides: Partial<CommerceScope> = {},
  admin: Partial<AdminCredential> = {},
): Promise<CommerceScope> {
  return testScope({
    admin: {
      apiKey: new Secret(FAKE_ADMIN_API_KEY),
      privateKey: new Secret((await adminTestKeys()).privatePem),
      gateway: 'production',
      ...admin,
    },
    ...overrides,
  });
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
  /** Shared admin keys and tokens (ADR-0020); default: none, so each admin call imports and signs for itself. */
  readonly adminTokens?: AdminTokenCache;
  readonly clock?: Clock;
  /** Allows writes (ADR-0021); default: a host without writes. */
  readonly writes?: WriteHost;
  /** The monitors the caller may read (ADR-0022). */
  readonly monitors?: MonitorHost;
}

/** A context like the stdio host builds, with a fresh cache per test. */
export function testContext(options: TestContextOptions): ToolContext {
  // The fake gateway judges JWT expiry by the clock the tools sign with, unless the test gave it its own.
  if (options.clock !== undefined) FakeLiveSearch.owning(options.fetch)?.admin.followClock(options.clock);
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  return {
    requestId: '0123456789abcdef',
    clock: options.clock ?? systemClock,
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
      ...(options.adminTokens === undefined ? {} : { adminTokens: options.adminTokens }),
    },
    grantedTools: options.grantedTools ?? [],
    ...(options.writes === undefined ? {} : { writes: options.writes }),
    ...(options.monitors === undefined ? {} : { monitors: options.monitors }),
  };
}
