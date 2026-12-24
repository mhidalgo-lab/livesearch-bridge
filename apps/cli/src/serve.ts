// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge serve`: the team server (ADR-0015). Opens the database, checks the master keys against it, builds
// the web-runtime app and puts it on a Node listener. Logs go to stderr; nothing here prints a key.
import type { Server } from 'node:http';
import { createAdaptorServer } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { FailureThrottle, KeyRing, unknownKids } from '@livesearch-bridge/auth';
import {
  CORE_TOOLS,
  createLogger,
  createOtlpTelemetry,
  type FetchLike,
  LimiterPool,
  type Logger,
  outboundFetch,
  systemClock,
  VERSION,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import {
  type AppEnv,
  adminRoutes,
  createApp,
  createTokenBucketLimiter,
  memoryFailureThrottle,
  purgeExpiredAudit,
  purgeMonitorRuns,
  purgeStaleState,
  runDueMonitors,
} from '@livesearch-bridge/http-app';
import { createSqlStorage } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import type { Hono } from 'hono';
import { ConfigError } from './config.ts';
import { type MonitorTimer, startMonitorTimer } from './monitor-timer.ts';
import { pinnedFetch, systemResolveHost } from './pinned-fetch.ts';
import { isLoopbackHost, type ServeConfig } from './serve-config.ts';

const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Expired tasks hold catalog text (ADR-0025), so they go sooner than the rest. */
const TASK_PURGE_INTERVAL_MS = 5 * 60 * 1000;
const SHUTDOWN_GRACE_MS = 5_000;
/** Monitors one tick runs, one after another (ADR-0022). */
const MONITORS_PER_TICK = 5;

export interface ServeHandle {
  /** The port the listener is bound to. */
  readonly port: number;
  close(): Promise<void>;
}

export interface ServeOptions {
  readonly fetch?: FetchLike;
  readonly logger?: Logger;
  /** Routes for `/admin/v1` (P3-09); default: the admin API over this server's storage. */
  readonly adminRoutes?: Hono<AppEnv>;
  /** Install SIGINT/SIGTERM handlers that close the server (default true; tests turn it off). */
  readonly handleSignals?: boolean;
}

export async function startServe(config: ServeConfig, options: ServeOptions = {}): Promise<ServeHandle> {
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const driver = openSqlite(config.dbPath);
  const storage = createSqlStorage(driver);
  let server: Server | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let taskTimer: ReturnType<typeof setInterval> | undefined;
  /** Tasks still working (ADR-0025), and the signal that stops them. */
  const working = new Set<Promise<unknown>>();
  const stopTasks = new AbortController();
  let monitors: MonitorTimer | undefined;
  const telemetry =
    config.otlp === undefined
      ? undefined
      : createOtlpTelemetry({
          settings: config.otlp,
          host: 'serve',
          version: VERSION,
          clock: systemClock,
          random: webCryptoRandom,
          logger,
          fetch: outboundFetch,
          background: true,
        });
  const closeAll = async (): Promise<void> => {
    clearInterval(timer);
    clearInterval(taskTimer);
    const monitorsDone = monitors?.stop(SHUTDOWN_GRACE_MS);
    const s = server;
    if (s !== undefined) {
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => s.closeAllConnections(), SHUTDOWN_GRACE_MS);
        force.unref();
        s.close(() => {
          clearTimeout(force);
          resolve();
        });
        s.closeIdleConnections();
      });
    }
    // Their audit rows and outcomes are written before the database closes.
    stopTasks.abort();
    if (working.size > 0) {
      let limit: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...working]),
        new Promise((resolve) => {
          limit = setTimeout(resolve, SHUTDOWN_GRACE_MS);
        }),
      ]);
      clearTimeout(limit);
    }
    await monitorsDone;
    await telemetry?.shutdown();
    await storage.close();
  };
  try {
    await storage.migrate();
    const ring = await KeyRing.fromKeys([...config.masterKeys]);
    const check = await unknownKids(storage, ring);
    if (check.unknownKids.length > 0) {
      throw new ConfigError(
        `The database holds secrets sealed with master key id${check.unknownKids.length === 1 ? '' : 's'} ${check.unknownKids.join(', ')}, which none of the configured keys has. Add the missing key to LB_MASTER_KEY or LB_MASTER_KEY_FILE (a key id is the first 8 hex characters of the SHA-256 of the key). Refusing to start.`,
      );
    }
    if (check.malformed > 0) logger.warn('stored secrets in an unknown format', { count: check.malformed });

    const fetch = options.fetch ?? outboundFetch;
    const rateLimiter = createTokenBucketLimiter({
      perMinute: {
        token: config.rateLimitPerMinute,
        user: config.rateLimitPerMinute * 2,
        credential: config.credentialRateLimitPerMinute,
      },
    });
    const admin =
      options.adminRoutes ??
      adminRoutes({
        storage,
        ring,
        fetch,
        clock: systemClock,
        random: webCryptoRandom,
        logger,
        tools: CORE_TOOLS,
        rateLimiter,
        monitors: { webhookHosts: config.webhookHosts },
        hardCallBudget: config.limits.callBudget,
        ...(telemetry === undefined ? {} : { telemetry }),
        ...(config.endpointOverride === undefined ? {} : { endpointOverride: config.endpointOverride }),
        ...(config.identity === undefined
          ? {}
          : {
              oauth: {
                enabled: config.identity.oauth.enabled,
                metadataHosts: config.identity.oauth.metadataHosts,
              },
            }),
      });
    const limiterPool = new LimiterPool(config.concurrency);
    const app = createApp({
      monitors: true,
      limiterPool,
      storage,
      ring,
      fetch,
      clock: systemClock,
      random: webCryptoRandom,
      logger,
      tools: CORE_TOOLS,
      limits: config.limits,
      concurrency: config.concurrency,
      writesPerHour: config.writesPerHour,
      cache: config.cache,
      allowedHosts: config.allowedHosts,
      allowedOrigins: config.allowedOrigins,
      trustProxy: config.trustProxy,
      clientAddress: (c) => getConnInfo(c).remote.address,
      rateLimiter,
      throttle: memoryFailureThrottle(new FailureThrottle()),
      version: VERSION,
      adminRoutes: admin,
      ...(telemetry === undefined ? {} : { telemetry }),
      ...(config.tasks
        ? {
            tasks: {
              stop: stopTasks.signal,
              defer: () => (work: Promise<unknown>) => {
                working.add(work);
                const done = () => working.delete(work);
                work.then(done, done);
              },
            },
          }
        : {}),
      apps: config.apps,
      ...(config.identity === undefined ? {} : { identity: config.identity }),
      ...(config.endpointOverride === undefined ? {} : { endpointOverride: config.endpointOverride }),
      // Client metadata documents (ADR-0019, T51): every address of the host is vetted (public only) and the
      // connection goes to a vetted address. Not in the loopback test mode, where the document is on 127.0.0.1, nor
      // when a test injects its own fetch.
      ...(options.fetch !== undefined || config.identity?.oauth.allowLoopbackMetadata === true
        ? {}
        : { oauthFetch: pinnedFetch(systemResolveHost), oauthResolveHost: systemResolveHost }),
    });

    const purge = (): void => {
      purgeStaleState(storage, Date.now(), config.auditRetentionDays).then(
        (r) => {
          if (
            r.usage + r.toolUsage + r.sessions + r.loginTransactions + r.setupCodes + r.changes + r.tasks >
            0
          )
            logger.info('stale rows purged', { ...r });
        },
        (error: unknown) =>
          logger.error('stale purge failed', { error: error instanceof Error ? error.name : typeof error }),
      );
      purgeMonitorRuns(storage, Date.now(), config.auditRetentionDays).catch((error: unknown) =>
        logger.error('monitor history purge failed', {
          error: error instanceof Error ? error.name : typeof error,
        }),
      );
      purgeExpiredAudit(storage, Date.now(), config.auditRetentionDays).then(
        (n) => {
          if (n > 0) logger.info('audit rows purged', { rows: n, retentionDays: config.auditRetentionDays });
        },
        (error: unknown) =>
          logger.error('audit purge failed', { error: error instanceof Error ? error.name : typeof error }),
      );
    };
    purge();
    timer = setInterval(purge, PURGE_INTERVAL_MS);
    timer.unref();
    taskTimer = setInterval(() => {
      storage.tasks
        .purge(Date.now())
        .catch((error: unknown) =>
          logger.error('task purge failed', { error: error instanceof Error ? error.name : typeof error }),
        );
    }, TASK_PURGE_INTERVAL_MS);
    taskTimer.unref();

    const runnerDeps = {
      storage,
      ring,
      fetch,
      clock: systemClock,
      random: webCryptoRandom,
      logger,
      limits: config.limits,
      pool: limiterPool,
      rateLimiter,
      ...(telemetry === undefined ? {} : { telemetry }),
      ...(config.identity === undefined ? {} : { publicUrl: config.identity.publicUrl }),
      ...(config.endpointOverride === undefined ? {} : { endpointOverride: config.endpointOverride }),
      // Webhooks (ADR-0022): every address of the host is vetted and the connection goes to a vetted address.
      webhook: {
        hosts: config.webhookHosts,
        fetch: pinnedFetch(systemResolveHost),
        resolveHost: systemResolveHost,
      },
    };
    monitors = startMonitorTimer(
      (shouldStop, stop) =>
        runDueMonitors({ ...runnerDeps, stop }, { maxRuns: MONITORS_PER_TICK, shouldStop }),
      logger,
    );

    const s = createAdaptorServer({ fetch: app.fetch }) as Server;
    server = s;
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject);
      s.listen(config.port, config.host, () => {
        s.off('error', reject);
        resolve();
      });
    });
    const address = s.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;

    if (!isLoopbackHost(config.host) && config.defaultHosts) {
      logger.warn(
        'listening on a non-loopback address without LB_SERVE_ALLOWED_HOSTS: requests that name this server by any other host are refused (403). Set LB_SERVE_ALLOWED_HOSTS to the names clients use, and put TLS in front (docs/guide/docker.md).',
        { host: config.host },
      );
    } else if (!isLoopbackHost(config.host)) {
      logger.warn('listening on a non-loopback address: terminate TLS in front of this server', {
        host: config.host,
      });
    }
    if (config.masterKeyFileOpen) {
      logger.warn('LB_MASTER_KEY_FILE is readable by group or other users; restrict it with chmod 600');
    }
    if (config.identitySecretFileOpen) {
      logger.warn(
        'a LB_*_CLIENT_SECRET_FILE is readable by group or other users; restrict it with chmod 600',
      );
    }
    for (const warning of config.deprecations ?? []) logger.warn(warning);
    for (const warning of config.identity?.warnings ?? []) logger.warn(warning);
    if (config.identity !== undefined) {
      logger.info('sign-in is on', {
        publicUrl: config.identity.publicUrl,
        providers: config.identity.providers.map((p) => p.kind),
        tokenSignIn: config.identity.tokenSignIn,
      });
    }
    if (config.endpointOverride !== undefined) {
      logger.warn(
        'LB_TEST_ENDPOINT is set: every upstream request goes to a local test endpoint, not to Adobe',
      );
    }
    logger.info('serving', {
      version: VERSION,
      host: config.host,
      port,
      db: config.dbPath,
      tools: CORE_TOOLS.length,
      allowedHosts: config.allowedHosts,
      trustProxy: config.trustProxy,
      auditRetentionDays: config.auditRetentionDays,
      webhookHosts: config.webhookHosts.length,
    });

    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= closeAll();
      return closing;
    };
    if (options.handleSignals !== false) {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          logger.info('shutting down', { signal });
          close().then(
            () => {
              process.exitCode = 0;
            },
            () => {
              process.exitCode = 1;
            },
          );
        });
      }
    }
    return { port, close };
  } catch (error) {
    await closeAll().catch(() => undefined);
    throw error;
  }
}
