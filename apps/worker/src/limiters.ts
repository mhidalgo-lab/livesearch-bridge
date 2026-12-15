// SPDX-License-Identifier: Apache-2.0
// The rate limiter and the authentication failure throttle of the Worker, in ONE place (ADR-0016). Today both live in
// the isolate's memory, which is per isolate and therefore approximate across a fleet; P4-04 replaces this function
// with the Rate Limiting binding (and, opt-in, the Durable Object limiter) without touching the rest of the host.
import { FailureThrottle } from '@livesearch-bridge/auth';
import {
  type AuthFailureThrottle,
  createTokenBucketLimiter,
  memoryFailureThrottle,
  type RateLimiter,
} from '@livesearch-bridge/http-app';
import type { WorkerConfig } from './config.ts';

export interface Limiters {
  readonly rateLimiter: RateLimiter;
  readonly throttle: AuthFailureThrottle;
}

export function createLimiters(config: WorkerConfig): Limiters {
  return {
    rateLimiter: createTokenBucketLimiter({
      perMinute: {
        token: config.rateLimitPerMinute,
        user: config.rateLimitPerMinute * 2,
        credential: config.credentialRateLimitPerMinute,
      },
    }),
    throttle: memoryFailureThrottle(new FailureThrottle()),
  };
}
