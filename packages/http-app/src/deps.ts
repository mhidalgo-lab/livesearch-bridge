// SPDX-License-Identifier: Apache-2.0

import type { IdentitySettings, KeyRing, ResolveHost } from '@livesearch-bridge/auth';
import type {
  Clock,
  FetchLike,
  LimiterPool,
  Limits,
  Logger,
  Random,
  Telemetry,
  ToolDefinition,
} from '@livesearch-bridge/core';
import type { Storage } from '@livesearch-bridge/storage';
import type { Context, Hono } from 'hono';
import type { AppEnv } from './env.ts';
import type { AuthPageRenderer } from './identity-pages.ts';
import type { RateLimiter } from './ratelimit.ts';
import type { AuthFailureThrottle } from './throttle.ts';

/** How this host runs MCP tasks (ADR-0025): work that goes on after the response. */
export interface TaskHost {
  /** Keeps work running for this request; undefined: this request cannot, so it runs synchronously. */
  readonly defer: (c: Context<AppEnv>) => ((work: Promise<unknown>) => void) | undefined;
  /** Longest one task may run here (the platform's limit on background work); unset: none. */
  readonly maxRunMs?: number;
  /** Aborted when the host is closing: running tasks stop and are recorded as failed. */
  readonly stop?: AbortSignal;
  /** Called when a task's work is over (telemetry flush). */
  readonly afterTask?: () => Promise<void>;
}

/** Everything `createApp` needs. The host (Node today, Workers in phase 4) supplies the platform pieces. */
export interface AppDeps {
  readonly storage: Storage;
  readonly ring: KeyRing;
  /** Upstream fetch (`outboundFetch` in production, a loopback router in tests). */
  readonly fetch: FetchLike;
  readonly clock: Clock;
  readonly random: Random;
  /** Writes to stderr in `serve`. Receives access-log lines, errors and audit failures. */
  readonly logger: Logger;
  /** The tool catalogue a workspace's groups and names select from (normally `CORE_TOOLS`). */
  readonly tools: readonly ToolDefinition[];
  /** Per-call limits; `limits.callBudget` is also the server's hard cap on a workspace or grant budget. */
  readonly limits: Limits;
  /**
   * Most upstream requests one HTTP request may make in total, shared by every call of a JSON-RPC batch (ADR-0016:
   * the Workers plans count subrequests and D1 queries per invocation, not per tool call). Unset: no such limit
   * (`serve`). Tools whose declared cost exceeds it are hidden, like those above the call budget.
   */
  readonly requestBudget?: number;
  /** Upstream requests in flight per credential. */
  readonly concurrency: number;
  /** Search quality monitors (ADR-0022): their read tools are offered. The host also runs them. */
  readonly monitors?: boolean;
  /** The per-credential concurrency pool, when the host shares it with the monitor runner. */
  readonly limiterPool?: LimiterPool;
  /** Writes claimed per hour over the whole deployment (`LB_WRITES_PER_HOUR`, ADR-0021). Default 30. */
  readonly writesPerHour?: number;
  /** Response cache on or off (`LB_CACHE`). */
  readonly cache: boolean;
  /**
   * Most estimated heap bytes the isolate-wide response cache may hold. The host sizes it for its own memory (a Worker
   * isolate has 128 MB in all; ADR-0016). Default `DEFAULT_CACHE_MAX_BYTES`, the value for a Node process.
   */
  readonly cacheMaxBytes?: number;
  /** `Host` header values (lower case, with the port) the server answers to. */
  readonly allowedHosts: readonly string[];
  /** Skip the `Host` check: the platform already delivers only the names the app is bound to (Workers). */
  readonly anyHost?: boolean;
  /** `Origin` values accepted; a request with any other `Origin` is refused. Empty: no browser origin. */
  readonly allowedOrigins: readonly string[];
  /** Take the client address from the last `X-Forwarded-For` hop (only behind a proxy that sets it). */
  readonly trustProxy: boolean;
  /** The peer address from the platform's connection (used unless `trustProxy` finds a forwarded hop). */
  readonly clientAddress?: (c: Context<AppEnv>) => string | undefined;
  readonly rateLimiter: RateLimiter;
  readonly throttle: AuthFailureThrottle;
  /**
   * Mounts `POST /admin/v1/bootstrap` (ADR-0016) when set: at least 32 characters, compared in constant time against
   * the `LB-Bootstrap-Secret` header. Unset (the default, and always on `serve`): the route does not exist.
   */
  readonly bootstrapSecret?: string;
  readonly version: string;
  /** Routes mounted at `/admin/v1` behind the same bearer authentication (P3-09). */
  readonly adminRoutes?: Hono<AppEnv>;
  /**
   * Sign-in and panel settings (ADR-0017). The `/auth/*` routes and the session middleware of `/admin` exist only when
   * this is set. Parse them with `identityFrom`.
   */
  readonly identity?: IdentitySettings;
  /**
   * The fetch identity requests go through (default: `fetch`). The app wraps it with the allow-list built from the
   * configured providers, so it is only ever called for their hosts; tests pass a fake provider here.
   */
  readonly identityFetch?: FetchLike;
  /**
   * The fetch client metadata documents (CIMD, ADR-0019) are read with (default: `fetch`, the outbound fetch). The app
   * only ever calls it for URLs on the hosts of `LB_OAUTH_CLIENT_METADATA_HOSTS`; tests pass a fake client host here.
   */
  readonly oauthFetch?: FetchLike;
  /**
   * Resolves a client metadata host to its addresses before the fetch (Node: `node:dns`); every address must be public
   * (T51). The Worker passes none: it cannot reach a private network.
   */
  readonly oauthResolveHost?: ResolveHost;
  /**
   * The panel (`packages/admin-ui`), mounted at `/admin` behind the session middleware, after `/admin/v1`. Its routes
   * are relative to `/admin`. Mounted only together with `identity`.
   */
  readonly panel?: Hono<AppEnv>;
  /** Renders the sign-in pages; default: the minimal built-in pages. */
  readonly authPages?: AuthPageRenderer;
  /** Records tool calls and upstream requests (ADR-0023); the host owns the exporter and flushes it. */
  readonly telemetry?: Telemetry;
  /** MCP tasks for the long read tools (ADR-0025). Unset (`LB_TASKS=off`): every call is synchronous. */
  readonly tasks?: TaskHost;
  /** The MCP Apps view (ADR-0025; `LB_APPS`). */
  readonly apps?: boolean;
  /** Test-only upstream override (loopback), copied into every tool context. */
  readonly endpointOverride?: string;
}

/** Response cache size when the host does not set one (a Node process). */
export const DEFAULT_CACHE_MAX_BYTES = 128 * 1024 * 1024;

/** Largest request body the server reads (ADR-0015). */
export const MAX_BODY_BYTES = 1_048_576;
