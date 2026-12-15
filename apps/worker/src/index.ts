// SPDX-License-Identifier: Apache-2.0
// The team server as a Cloudflare Worker (ADR-0016): the same Hono app as `serve`, on D1. The `scheduled` handler
// (audit purge, key re-seal) is added by P4-07.
import { type BootEnv, type BootOptions, createBooter } from './boot.ts';

export { PLAN_PRESETS } from './plan.ts';
// The Durable Object class of the opt-in exact limiter (P4-04); the migration in wrangler.jsonc names it.
export { RateLimiterDO } from './rate-limiter-do.ts';

export interface WorkerOptions extends BootOptions {
  /** Test hook: the clock of the boot backoff. */
  readonly now?: () => number;
}

interface Handler {
  fetch(request: Request, env: BootEnv): Promise<Response>;
}

/**
 * Builds the handler. Boot state lives in this closure, so one handler is one isolate's worth of shared services:
 * nothing about a request is kept between requests.
 */
export function createWorker(options: WorkerOptions = {}): Handler {
  let booter: ReturnType<typeof createBooter> | undefined;
  return {
    async fetch(request, env) {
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
      return state.booted.app.fetch(request);
    },
  };
}

export default createWorker();
