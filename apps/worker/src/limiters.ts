// SPDX-License-Identifier: Apache-2.0
// The rate limiter and the authentication failure throttle of the Worker, in ONE place (ADR-0016, P4-04).
//
// `binding` (default): the Rate Limiting bindings. Counts are per Cloudflare location and eventually consistent, so
// limits are approximate; the binding has no cost argument and cannot refund. `durable-object` (opt in): exact token
// buckets in a SQLite-backed Durable Object (`rate-limiter-do.ts`). Neither ever throws: a limiter that cannot decide
// answers "ok" and logs, so an outage of the limiter never becomes an outage of the server.

import type { Logger } from '@livesearch-bridge/core';
import {
  type AuthFailureThrottle,
  type RateClass,
  type RateDecision,
  type RateLimiter,
  rateCapacities,
} from '@livesearch-bridge/http-app';
import { ConfigError, type WorkerConfig } from './config.ts';
import { classOf, objectNameFor } from './rate-buckets.ts';

/** The part of a Rate Limiting binding used here. */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The part of the Durable Object namespace and its RPC stub used here. */
export interface RateLimiterNamespace {
  getByName(name: string): {
    take(keys: string[], cost: number, perMinute: Record<RateClass, number>): Promise<RateDecision>;
  };
}

export interface LimiterBindings {
  readonly RATE_LIMIT_TOKEN?: RateLimitBinding | undefined;
  readonly RATE_LIMIT_USER?: RateLimitBinding | undefined;
  readonly RATE_LIMIT_CREDENTIAL?: RateLimitBinding | undefined;
  /** Anonymous OAuth endpoints per client address (ADR-0019); needed only while `LB_OAUTH=on`. */
  readonly RATE_LIMIT_OAUTH?: RateLimitBinding | undefined;
  /** Client registrations per client address (ADR-0019); needed only while `LB_OAUTH=on`. */
  readonly RATE_LIMIT_OAUTH_REGISTER?: RateLimitBinding | undefined;
  readonly AUTH_FAILURES?: RateLimitBinding | undefined;
  readonly RATE_LIMITER?: RateLimiterNamespace | undefined;
}

export interface Limiters {
  readonly rateLimiter: RateLimiter;
  readonly throttle: AuthFailureThrottle;
}

/** Period of every Rate Limiting binding in `wrangler.jsonc`, in seconds; the `Retry-After` of a refusal. */
export const BINDING_PERIOD_SECONDS = 60;
/** The Durable Object is asked at most this long; a slower answer counts as a failure (answered "ok"). */
export const DURABLE_OBJECT_TIMEOUT_MS = 2_000;

const errorName = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

/**
 * A limiter over the Rate Limiting bindings, one per key class. A call of cost `n` makes `n` `limit()` calls (the
 * binding has no cost argument). `takeAll` goes key by key and stops at the first refusal, but the binding cannot
 * refund: units already taken from earlier keys stay taken, so a refused `takeAll` may leave the first bucket charged.
 * That is the accepted approximation of this mode; the Durable Object mode is all-or-nothing.
 */
export function createBindingLimiter(
  bindings: Readonly<Record<RateClass, RateLimitBinding>>,
  logger: Logger,
  periodSeconds: number = BINDING_PERIOD_SECONDS,
): RateLimiter {
  const refused: RateDecision = { ok: false, retryAfterSeconds: periodSeconds };
  const takeAll = async (keys: readonly string[], cost: number): Promise<RateDecision> => {
    for (const key of keys) {
      const cls = classOf(key);
      try {
        const answers = await Promise.all(Array.from({ length: cost }, () => bindings[cls].limit({ key })));
        if (answers.some((a) => !a.success)) return refused;
      } catch (error) {
        logger.warn('rate limit binding failed; allowing', { class: cls, error: errorName(error) });
      }
    }
    return { ok: true };
  };
  return { take: (key, cost) => takeAll([key], cost), takeAll: (keys, cost) => takeAll(keys, cost) };
}

/** The failure throttle over one binding keyed by client address: the call that goes over the limit is refused. */
export function createBindingThrottle(
  binding: RateLimitBinding,
  logger: Logger,
  periodSeconds: number = BINDING_PERIOD_SECONDS,
): AuthFailureThrottle {
  return {
    async fail(clientKey) {
      try {
        const { success } = await binding.limit({ key: clientKey });
        return success ? 0 : periodSeconds;
      } catch (error) {
        logger.warn('auth failure binding failed; allowing', { error: errorName(error) });
        return 0;
      }
    },
  };
}

/**
 * The exact limiter: one Durable Object request per check. All keys of a call are debited in ONE object (named by
 * `objectNameFor`: the user's for token, user and pass-through buckets, else the credential's), so `takeAll` is atomic.
 */
export function createDurableObjectLimiter(
  namespace: RateLimiterNamespace,
  perMinute: Readonly<Record<RateClass, number>>,
  logger: Logger,
  timeoutMs: number = DURABLE_OBJECT_TIMEOUT_MS,
): RateLimiter {
  const takeAll = async (keys: readonly string[], cost: number): Promise<RateDecision> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const call = namespace.getByName(objectNameFor(keys)).take([...keys], cost, { ...perMinute });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      });
      return await Promise.race([call, timeout]);
    } catch (error) {
      logger.warn('rate limit object failed; allowing', { error: errorName(error) });
      return { ok: true };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  return { take: (key, cost) => takeAll([key], cost), takeAll: (keys, cost) => takeAll(keys, cost) };
}

function need<T>(value: T | undefined, name: string): T {
  if (value === undefined || value === null) {
    throw new ConfigError(`The binding ${name} is missing. See wrangler.jsonc.`);
  }
  return value;
}

/** Builds both from the configuration; a binding the chosen mode needs but the deployment lacks fails the boot. */
export function createLimiters(config: WorkerConfig, env: LimiterBindings, logger: Logger): Limiters {
  const throttle = createBindingThrottle(need(env.AUTH_FAILURES, 'AUTH_FAILURES'), logger);
  if (config.rateLimiter === 'durable-object') {
    return {
      rateLimiter: createDurableObjectLimiter(
        need(env.RATE_LIMITER, 'RATE_LIMITER'),
        rateCapacities({
          token: config.rateLimitPerMinute,
          user: config.rateLimitPerMinute * 2,
          credential: config.credentialRateLimitPerMinute,
        }),
        logger,
      ),
      throttle,
    };
  }
  const token = need(env.RATE_LIMIT_TOKEN, 'RATE_LIMIT_TOKEN');
  // The OAuth bindings are needed only while OAuth is on (a deployment made before 0.6 lacks them); otherwise no
  // `oauth` key is ever taken, and the token binding stands in.
  const oauthOn = config.identity?.oauth.enabled === true;
  return {
    rateLimiter: createBindingLimiter(
      {
        token,
        user: need(env.RATE_LIMIT_USER, 'RATE_LIMIT_USER'),
        credential: need(env.RATE_LIMIT_CREDENTIAL, 'RATE_LIMIT_CREDENTIAL'),
        oauth: oauthOn ? need(env.RATE_LIMIT_OAUTH, 'RATE_LIMIT_OAUTH') : token,
        'oauth-register': oauthOn ? need(env.RATE_LIMIT_OAUTH_REGISTER, 'RATE_LIMIT_OAUTH_REGISTER') : token,
        // The global registration bucket shares the registration binding (10 a minute: a binding has no hourly
        // period); the Durable Object limiter enforces the exact 30 an hour.
        'oauth-global': oauthOn ? need(env.RATE_LIMIT_OAUTH_REGISTER, 'RATE_LIMIT_OAUTH_REGISTER') : token,
      },
      logger,
    ),
    throttle,
  };
}
