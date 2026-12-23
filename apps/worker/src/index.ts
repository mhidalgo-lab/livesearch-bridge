// SPDX-License-Identifier: Apache-2.0
// The team server as a Cloudflare Worker (ADR-0016): the same Hono app as `serve`, on D1. The `scheduled` handler runs
// the audit purge and the master-key re-seal (P4-07).
import { auditJobsNotRun, runScheduledJobs } from '@livesearch-bridge/http-app';
import { createSqlStorage } from '@livesearch-bridge/storage';
import { createD1Driver } from '@livesearch-bridge/storage-d1';
import { type BootEnv, type Booter, type BootOptions, createBooter } from './boot.ts';

export { PLAN_PRESETS } from './plan.ts';
// The Durable Object class of the opt-in exact limiter (P4-04); the migration in wrangler.jsonc names it.
export { RateLimiterDO } from './rate-limiter-do.ts';

export interface WorkerOptions extends BootOptions {
  /** Test hook: the clock of the boot backoff. */
  readonly now?: () => number;
  /** Test hook: how long a boot may take before it counts as failed (default `BOOT_TIMEOUT_MS`). */
  readonly timeoutMs?: number;
}

/** The cron trigger of wrangler.jsonc that runs monitors; every other trigger runs the maintenance jobs. */
const MONITOR_CRON = '*/5 * * * *';

interface Handler {
  fetch(request: Request, env: BootEnv, ctx?: WaitUntil): Promise<Response>;
  scheduled(
    controller: { readonly scheduledTime: number; readonly cron?: string },
    env: BootEnv,
    ctx: WaitUntil,
  ): Promise<void>;
}

interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Runs `flush` in `waitUntil` once the response body has been sent. Not when `fetch` resolves: the answer of a
 * 2025-era MCP client is a stream, and the tool call may still be running then (ADR-0023).
 */
function flushAfter(response: Response, ctx: WaitUntil, flush: () => Promise<void>): Response {
  if (response.body === null) {
    ctx.waitUntil(flush());
    return response;
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  ctx.waitUntil(
    response.body
      .pipeTo(writable)
      // A client that went away: what is recorded is still sent.
      .catch(() => undefined)
      .then(flush),
  );
  return new Response(readable, response);
}

/**
 * Builds the handler. Boot state lives in this closure, so one handler is one isolate's worth of shared services:
 * nothing about a request is kept between requests.
 */
export function createWorker(options: WorkerOptions = {}): Handler {
  let booter: Booter | undefined;
  return {
    async fetch(request, env, ctx) {
      // The environment is fixed for the life of an isolate; a changed secret or variable is a new deployment.
      booter ??= createBooter(env, options);
      const state = await booter();
      if (state.kind === 'unavailable') {
        return Response.json(
          { error: { code: 'unavailable', message: 'The server is not ready. Try again shortly.' } },
          {
            status: 503,
            headers: { 'Retry-After': String(state.retryAfterSeconds), 'Cache-Control': 'no-store' },
          },
        );
      }
      const { app, telemetry } = state.booted;
      if (ctx === undefined) return app.fetch(request);
      // The context lets a task keep working after the response (ADR-0025).
      const response = await app.fetch(request, {}, ctx as Parameters<typeof app.fetch>[2]);
      if (telemetry === undefined) return response;
      return flushAfter(response, ctx, () => telemetry.flush());
    },

    async scheduled(controller, env, ctx) {
      booter ??= createBooter(env, options);
      if (controller.cron === MONITOR_CRON) {
        const tick = (async () => {
          // A server that cannot boot is logged by the booter; the next tick is minutes away.
          const state = await booter();
          if (state.kind === 'unavailable') return;
          const { runMonitors, logger, telemetry } = state.booted;
          try {
            const report = await runMonitors();
            if (report.ran + report.paused + report.failed > 0) logger.info('monitor tick', { ...report });
          } catch (error) {
            logger.error('monitor tick failed', {
              error: error instanceof Error ? error.name : typeof error,
            });
          }
          await telemetry?.flush();
        })().catch(() => undefined);
        ctx.waitUntil(tick);
        await tick;
        return;
      }
      // The whole run is one promise the platform waits for; it never rejects (each job reports its own failure).
      const run = (async () => {
        // A boot that failed a moment ago is still backing off, and the next cron run is a whole period away: try the
        // boot once more now, skipping the backoff (a boot already in flight is joined, not repeated).
        const state = await booter({ retry: true });
        const now = options.now ?? Date.now;
        if (state.kind === 'unavailable') {
          // No job runs on a server that cannot boot. The failure is logged by the booter; record it where we can.
          try {
            if (env.DB !== undefined) {
              await auditJobsNotRun(createSqlStorage(createD1Driver(env.DB)), now(), 'failed=boot');
            }
          } catch {
            // The database may be the very thing that is broken; the log line is all there is.
          }
          return;
        }
        const { storage, ring, config, logger } = state.booted;
        for (const report of await runScheduledJobs({
          storage,
          ring,
          now,
          auditRetentionDays: config.auditRetentionDays,
        })) {
          if (report.didWork || report.status !== 'ok') {
            logger[report.status === 'ok' ? 'info' : 'error']('scheduled job', {
              job: report.job,
              status: report.status,
              summary: report.summary,
            });
          }
        }
      })().catch(() => undefined);
      ctx.waitUntil(run);
      await run;
    },
  };
}

export default createWorker();
