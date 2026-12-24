// SPDX-License-Identifier: Apache-2.0
// Boot of the Worker (ADR-0016): once per isolate, single flight, with a backoff after a failure. Boot parses the
// configuration, runs the shared migrations, checks the master keys against what is stored and builds the app. The
// booted app is isolate-scoped shared service state (pools, caches, key ring), not request state (hard rule 3).
import { KeyRing, unknownKids } from '@livesearch-bridge/auth';
import {
  type Clock,
  CORE_TOOLS,
  createLogger,
  createOtlpTelemetry,
  type DeprecatedConfig,
  type FetchLike,
  LimiterPool,
  type Logger,
  type OtlpTelemetry,
  outboundFetch,
  systemClock,
  VERSION,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import {
  type AppEnv,
  adminRoutes,
  createApp,
  runDueMonitors,
  type TickReport,
} from '@livesearch-bridge/http-app';
import { createSqlStorage, type Storage } from '@livesearch-bridge/storage';
import { createD1Driver, type D1DatabaseLike } from '@livesearch-bridge/storage-d1';
import type { Hono } from 'hono';
import { ConfigError, loadWorkerConfig, settingsOf, type WorkerConfig } from './config.ts';
import { createLimiters, type LimiterBindings } from './limiters.ts';

/** What the Worker needs from its environment: the D1 binding, the limiter bindings, plus the `LB_*` settings read by `settingsOf`. */
export interface BootEnv extends LimiterBindings {
  readonly DB?: D1DatabaseLike | undefined;
}

export interface Booted {
  readonly app: Hono<AppEnv>;
  /** For the scheduled jobs (P4-07), which have no request. */
  readonly storage: Storage;
  readonly ring: KeyRing;
  readonly config: WorkerConfig;
  readonly logger: Logger;
  /** One tick of the search quality monitors (ADR-0022). */
  readonly runMonitors: () => Promise<TickReport>;
  /** Absent: telemetry is off. The fetch handler flushes it after each request (ADR-0023). */
  readonly telemetry?: OtlpTelemetry | undefined;
}

export interface BootOptions {
  /** Upstream fetch (default `outboundFetch`; tests route it to the fake through Miniflare's outbound service). */
  readonly fetch?: FetchLike;
  readonly clock?: Clock;
  /** Test hook: the deprecated settings (default: the registry of core). */
  readonly deprecated?: readonly DeprecatedConfig[];
}

const env_has = (settings: Record<string, string | undefined>, name: string): boolean =>
  settings[name] !== undefined;

/** Builds the app for one environment. Throws `ConfigError` (own text, no key material) or a storage error. */
export async function boot(env: BootEnv, options: BootOptions = {}): Promise<Booted> {
  const config = loadWorkerConfig(settingsOf(env), options.deprecated);
  const logger = createLogger({ level: config.logLevel });
  if (env.DB === undefined) throw new ConfigError('The D1 binding DB is missing.');
  const storage = createSqlStorage(createD1Driver(env.DB));
  await storage.migrate();
  const ring = await KeyRing.fromKeys([...config.masterKeys]);
  const check = await unknownKids(storage, ring);
  if (check.unknownKids.length > 0) {
    throw new ConfigError(
      `The database holds secrets sealed with master key id${check.unknownKids.length === 1 ? '' : 's'} ${check.unknownKids.join(', ')}, which none of the configured keys has. Add the missing key to LB_MASTER_KEY (a key id is the first 8 hex characters of the SHA-256 of the key). Refusing to serve.`,
    );
  }
  if (check.malformed > 0) logger.warn('stored secrets in an unknown format', { count: check.malformed });

  if (
    config.rateLimiter === 'binding' &&
    (env_has(settingsOf(env), 'LB_RATE_LIMIT_PER_MINUTE') ||
      env_has(settingsOf(env), 'LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE'))
  ) {
    logger.warn(
      'LB_RATE_LIMIT_PER_MINUTE and LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE apply only to LB_RATE_LIMITER=durable-object; the binding limits are set in wrangler.jsonc',
    );
  }
  const fetch = options.fetch ?? outboundFetch;
  const clock = options.clock ?? systemClock;
  const { rateLimiter, throttle } = createLimiters(config, env, logger);
  // No timers: what a request records is sent by its `waitUntil`.
  const telemetry =
    config.otlp === undefined
      ? undefined
      : createOtlpTelemetry({
          settings: config.otlp,
          host: 'worker',
          version: VERSION,
          clock,
          random: webCryptoRandom,
          logger,
          fetch: outboundFetch,
          background: false,
        });
  const limiterPool = new LimiterPool(config.concurrency);
  const app = createApp({
    monitors: true,
    limiterPool,
    ...(telemetry === undefined ? {} : { telemetry }),
    storage,
    ring,
    fetch,
    clock,
    random: webCryptoRandom,
    logger,
    tools: CORE_TOOLS,
    limits: config.limits,
    requestBudget: config.plan.upstreamRequestsPerHttpRequest,
    concurrency: config.concurrency,
    writesPerHour: config.writesPerHour,
    cache: config.cache,
    cacheMaxBytes: config.cacheMaxBytes,
    allowedHosts: config.allowedHosts ?? [],
    anyHost: config.allowedHosts === undefined,
    allowedOrigins: config.allowedOrigins,
    // The client address is CF-Connecting-IP, set by the platform; there is no LB_TRUST_PROXY on a Worker.
    trustProxy: false,
    clientAddress: (c) => c.req.header('cf-connecting-ip'),
    rateLimiter,
    throttle,
    version: VERSION,
    apps: config.apps,
    ...(config.tasks
      ? {
          tasks: {
            defer: (c) => {
              try {
                const platform = c.executionCtx;
                return (work: Promise<unknown>) => platform.waitUntil(work);
              } catch {
                return undefined;
              }
            },
            maxRunMs: TASK_MAX_RUN_MS,
            ...(telemetry === undefined ? {} : { afterTask: () => telemetry.flush() }),
          },
        }
      : {}),
    adminRoutes: adminRoutes({
      monitors: { webhookHosts: config.webhookHosts },
      storage,
      ring,
      fetch,
      clock,
      random: webCryptoRandom,
      logger,
      tools: CORE_TOOLS,
      rateLimiter,
      ...(telemetry === undefined ? {} : { telemetry }),
      hardCallBudget: Math.min(config.limits.callBudget, config.plan.upstreamRequestsPerHttpRequest),
      ...(config.identity === undefined
        ? {}
        : {
            oauth: {
              enabled: config.identity.oauth.enabled,
              metadataHosts: config.identity.oauth.metadataHosts,
            },
          }),
    }),
    ...(config.bootstrapSecret === undefined ? {} : { bootstrapSecret: config.bootstrapSecret }),
    ...(config.identity === undefined ? {} : { identity: config.identity }),
  });
  for (const warning of config.deprecations) logger.warn(warning);
  for (const warning of config.identity?.warnings ?? []) logger.warn(warning);
  logger.info('booted', { version: VERSION, plan: config.plan.name, tools: CORE_TOOLS.length });
  const runMonitors = (): Promise<TickReport> =>
    runDueMonitors(
      {
        storage,
        ring,
        fetch,
        clock,
        random: webCryptoRandom,
        logger,
        limits: config.limits,
        requestBudget: config.plan.upstreamRequestsPerHttpRequest,
        pool: limiterPool,
        rateLimiter,
        ...(telemetry === undefined ? {} : { telemetry }),
        ...(config.identity === undefined ? {} : { publicUrl: config.identity.publicUrl }),
        // The platform keeps a Worker's requests off private networks; the hosts are the operator's list (ADR-0022).
        webhook: { hosts: config.webhookHosts, fetch: options.fetch ?? outboundFetch },
      },
      { maxRuns: config.plan.monitorsPerTick },
    );
  return { app, storage, ring, config, logger, telemetry, runMonitors };
}

/**
 * A task goes on in `waitUntil`, which the platform cancels 30 seconds after the response. It is stopped before that, so
 * it is recorded as failed and its audit row is written (ADR-0025).
 */
export const TASK_MAX_RUN_MS = 25_000;

export const BACKOFF_START_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
/** A boot that has not finished by then counts as failed (a stuck D1 call must not hold every request forever). */
export const BOOT_TIMEOUT_MS = 10_000;

export type BootState =
  | { readonly kind: 'ready'; readonly booted: Booted }
  | { readonly kind: 'unavailable'; readonly retryAfterSeconds: number };

/** Asks for the booted app. `retry` skips the backoff (the scheduled jobs: a cron period is too long to lose). */
export type Booter = (request?: { readonly retry?: boolean }) => Promise<BootState>;

class BootTimeout extends Error {
  override readonly name = 'BootTimeout';
}

/**
 * One boot per isolate. Concurrent callers share the same promise. After a failure (an error, or no answer within
 * `BOOT_TIMEOUT_MS`) nobody retries before the backoff (1 s, doubling, at most 60 s) has passed, so a broken
 * deployment costs one boot per interval, not one per request.
 */
export function createBooter(
  env: BootEnv,
  options: BootOptions & {
    readonly now?: () => number;
    readonly log?: Logger;
    readonly timeoutMs?: number;
  } = {},
): Booter {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? BOOT_TIMEOUT_MS;
  let ready: Booted | undefined;
  let inflight: Promise<BootState> | undefined;
  let retryAt = 0;
  let delay = BACKOFF_START_MS;
  const log = options.log ?? createLogger({ level: 'info' });

  const attempt = async (): Promise<BootState> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const booting = boot(env, options);
      // A boot that finishes after the timeout is not wasted: the next call finds it ready.
      booting.then(
        (booted) => {
          ready ??= booted;
        },
        () => undefined,
      );
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BootTimeout()), timeoutMs);
      });
      const booted = await Promise.race([booting, timeout]);
      ready = booted;
      return { kind: 'ready', booted };
    } catch (error) {
      // The reason is logged, never a key: ConfigError text is ours, anything else is logged by its name only.
      log.error('boot failed', {
        reason:
          error instanceof ConfigError ? error.message : error instanceof Error ? error.name : 'unknown',
        retryInSeconds: Math.ceil(delay / 1000),
      });
      retryAt = now() + delay;
      const retryAfterSeconds = Math.ceil(delay / 1000);
      delay = Math.min(delay * 2, BACKOFF_MAX_MS);
      return { kind: 'unavailable', retryAfterSeconds };
    } finally {
      clearTimeout(timer);
    }
  };

  return async (request = {}) => {
    if (ready !== undefined) return { kind: 'ready', booted: ready };
    if (inflight !== undefined) return inflight;
    const wait = retryAt - now();
    if (wait > 0 && request.retry !== true) {
      return { kind: 'unavailable', retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) };
    }
    inflight = attempt().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
}
