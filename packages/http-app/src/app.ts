// SPDX-License-Identifier: Apache-2.0
// The team server's Hono app (ADR-0015). Web runtime only: the host supplies storage, the upstream fetch, the clock and
// the client address. Middleware order: request id, client address, access log, Host, Origin, body cap, then bearer
// authentication on `/mcp/*` and `/admin/*`.

import { authenticate, bearerChallenge, isWorkspaceName } from '@livesearch-bridge/auth';
import { AdminTokenCache, LimiterPool, ResponseCache, uuidV4 } from '@livesearch-bridge/core';
import { LATEST_VERSION, type TokenScope } from '@livesearch-bridge/storage';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { bootstrapRoute } from './admin/bootstrap.ts';
import { changeRuntime } from './approvals.ts';
import { authRoutes } from './auth-routes.ts';
import type { AppDeps } from './deps.ts';
import { DEFAULT_CACHE_MAX_BYTES, MAX_BODY_BYTES } from './deps.ts';
import type { AppEnv } from './env.ts';
import { httpError } from './http.ts';
import { acceptsPublicOrigin, identityRuntime } from './identity.ts';
import { callAdminApi } from './internal-calls.ts';
import { clientKey } from './ip.ts';
import { storedKeysOpen } from './keycheck.ts';
import { mcpRoutes } from './mcp.ts';
import { looksLikeAccessToken, verifyAccessToken } from './oauth/bearer.ts';
import { isOAuthCorsPath, oauthRoutes, wellKnownRoutes } from './oauth/routes.ts';
import { type OAuthRuntime, oauthRuntime } from './oauth/runtime.ts';
import { panelSession } from './panel-session.ts';

/** How long a key check result is reused by `/readyz`. */
const KEY_CHECK_TTL_MS = 60_000;
/** How long the whole `/readyz` result is reused. */
const READY_TTL_MS = 5_000;
const MAX_LOGGED_PATH = 200;

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const allowedHosts = new Set(deps.allowedHosts.map((h) => h.toLowerCase()));
  const allowedOrigins = new Set(deps.allowedOrigins);
  // The panel and sign-in (ADR-0017) exist only with identity settings; their origin is the public URL.
  const panel = deps.identity === undefined ? undefined : identityRuntime(deps, deps.identity);
  // The OAuth authorization server (ADR-0019) exists only with `LB_OAUTH=on`, which needs the panel's settings.
  const oauth = deps.identity?.oauth.enabled === true ? oauthRuntime(deps, deps.identity.oauth) : undefined;
  const shared = {
    pool: deps.limiterPool ?? new LimiterPool(deps.concurrency),
    // Imported admin keys and signed tokens (ADR-0020): one per process on `serve`, one per isolate on the Worker
    // (the app is built once per isolate). Holds no request data; keyed by credential row id and key fingerprint.
    adminTokens: new AdminTokenCache(),
    responseCache: deps.cache
      ? new ResponseCache({
          maxEntries: 500,
          // Estimated heap (four times the wire size), as on stdio.
          maxBytes: deps.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES,
          clock: deps.clock,
        })
      : undefined,
  };

  // 1. Request id and fixed response headers, on every response (also errors and refusals). `nosniff` everywhere;
  // `no-store` on `/mcp/*` and `/admin/*` (a created token's secret is shown once and must not be cached).
  app.use('*', async (c, next) => {
    const id = uuidV4(deps.random);
    c.set('requestId', id);
    c.header('X-Request-Id', id);
    await next();
    const path = c.req.path;
    // The panel's fingerprinted assets keep their own immutable cache header.
    const noStore =
      path.startsWith('/mcp/') ||
      (path.startsWith('/admin/') && !path.startsWith('/admin/assets/')) ||
      path.startsWith('/auth/') ||
      path.startsWith('/oauth/');
    const apply = (headers: Headers): void => {
      headers.set('X-Request-Id', id);
      headers.set('X-Content-Type-Options', 'nosniff');
      if (noStore) headers.set('Cache-Control', 'no-store');
    };
    try {
      apply(c.res.headers);
    } catch {
      c.res = new Response(c.res.body, c.res);
      apply(c.res.headers);
    }
  });

  // 2. Client address: the last forwarded hop behind a trusted proxy (when it is an IP address; anything else is
  // ignored), else the peer address from the host platform (also only when it is an IP address, else `unknown`). IPv6 clients count by their /64 (see `clientKey`).
  app.use('*', async (c, next) => {
    let address: string | undefined;
    if (deps.trustProxy) {
      const hops = c.req.header('x-forwarded-for')?.split(',');
      const last = hops?.[hops.length - 1]?.trim();
      if (last !== undefined) address = clientKey(last);
    }
    if (address === undefined) {
      const peer = deps.clientAddress?.(c);
      // Never the raw text: a header that is not an IP address would be a free key to mint (and to store).
      address = peer === undefined ? undefined : clientKey(peer);
    }
    c.set('clientAddress', address ?? 'unknown');
    await next();
  });

  // 3. Access log: one line per request, after the answer. Method, path without query, status, duration, request id.
  app.use('*', async (c, next) => {
    const started = deps.clock.now();
    await next();
    deps.logger.info('request', {
      method: c.req.method,
      path: new URL(c.req.url).pathname.slice(0, MAX_LOGGED_PATH),
      status: c.res.status,
      ms: Math.max(0, deps.clock.now() - started),
      requestId: c.get('requestId'),
    });
  });

  // 4. Host (DNS rebinding) and Origin (browsers) checks. `/healthz` answers to any Host so a container healthcheck
  // keeps working behind a public name.
  app.use('*', async (c, next) => {
    if (c.req.path !== '/healthz') {
      const host = c.req.header('host')?.toLowerCase();
      if (deps.anyHost !== true && (host === undefined || !allowedHosts.has(host))) {
        return httpError(c, 403, 'forbidden', 'This host name is not allowed.');
      }
    }
    const origin = c.req.header('origin');
    // The anonymous OAuth endpoints answer browser-based clients of any origin (ADR-0019): CORS `*`, no credentials,
    // and none of them reads a cookie. Every other path keeps the rule below.
    if (oauth !== undefined && isOAuthCorsPath(c.req.path)) {
      if (c.req.method === 'OPTIONS') {
        return c.body(null, 204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
          'Access-Control-Max-Age': '600',
        });
      }
      await next();
      try {
        c.res.headers.set('Access-Control-Allow-Origin', '*');
      } catch {
        c.res = new Response(c.res.body, c.res);
        c.res.headers.set('Access-Control-Allow-Origin', '*');
      }
      return;
    }
    // The origin of `LB_PUBLIC_URL` is accepted for the panel and sign-in paths only, never for `/mcp` or `/admin/v1`.
    const publicOrigin = panel !== undefined && origin === panel.origin && acceptsPublicOrigin(c.req.path);
    if (origin !== undefined && !publicOrigin && !allowedOrigins.has(origin)) {
      return httpError(c, 403, 'forbidden', 'This origin is not allowed.');
    }
    await next();
  });

  // 5. Body cap: Content-Length is checked, and a body without one is counted while it is read.
  app.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) =>
        httpError(c as never, 413, 'payload_too_large', 'The request body is larger than 1 MiB.'),
    }),
  );

  // 6. Bearer authentication. The token is verified first; the failure throttle is consulted only when verification
  // fails, so a flood of bad guesses never blocks a valid token (ADR-0015).
  // An `mcp` token reaches `/mcp/*` only and an `admin` token `/admin/*` only (ADR-0014): the wrong surface is the same
  // generic 401 as any other failure.
  // The bootstrap route (ADR-0016) is registered before the admin middleware and is not behind a bearer token: its
  // credential is the host's bootstrap secret.
  if (deps.bootstrapSecret !== undefined)
    app.route('/admin/v1/bootstrap', bootstrapRoute(deps, deps.bootstrapSecret));
  app.use('/mcp/*', bearerAuth(deps, 'mcp', oauth));
  app.use('/admin/v1/*', bearerAuth(deps, 'admin', undefined));

  // Sign-in and the panel (ADR-0017). `/admin/v1` stays cookie-free: the session middleware skips it and the panel
  // reaches the API in process (`callAdminApi`).
  if (panel !== undefined) {
    const rt = panel;
    app.use('/auth', async (_c, next) => {
      await rt.loadUi();
      await next();
    });
    app.use('/auth/*', async (_c, next) => {
      await rt.loadUi();
      await next();
    });
    app.route('/auth', authRoutes(deps, panel));
    app.use('/admin/*', panelSession(deps, panel, changeRuntime(deps, shared)));
    if (oauth !== undefined) {
      app.route('/.well-known', wellKnownRoutes(oauth));
      app.route('/oauth', oauthRoutes(deps, panel, oauth));
    }
  }

  app.get('/healthz', (c) => c.json({ status: 'ok' }));

  // `/readyz` is unauthenticated, and each answer costs database queries, so the whole result is reused for a few
  // seconds per process (concurrent requests share one check): a flood of probes costs one check per interval.
  let keyCheck: { at: number; ok: boolean } | undefined;
  let readiness: { at: number; result: Promise<string | undefined> } | undefined;
  const checkReady = async (): Promise<string | undefined> => {
    try {
      await deps.storage.ping();
      if ((await deps.storage.schemaVersion()) !== LATEST_VERSION) return 'schema';
      const now = deps.clock.now();
      if (keyCheck === undefined || now - keyCheck.at >= KEY_CHECK_TTL_MS) {
        keyCheck = { at: now, ok: await storedKeysOpen(deps.storage, deps.ring) };
      }
      return keyCheck.ok ? undefined : 'keys';
    } catch {
      return 'storage';
    }
  };
  app.get('/readyz', async (c) => {
    const now = deps.clock.now();
    if (readiness === undefined || now - readiness.at >= READY_TTL_MS || now < readiness.at) {
      readiness = { at: now, result: checkReady() };
    }
    const reason = await readiness.result;
    return reason === undefined ? c.json({ status: 'ok' }) : c.json({ status: 'unavailable', reason }, 503);
  });

  app.route(
    '/mcp',
    mcpRoutes(deps, shared, oauth === undefined ? undefined : (path) => challengeFor(oauth, path, true)),
  );

  // Mount point for the admin REST API (P3-09), behind the same bearer authentication as `/mcp/*`.
  if (deps.adminRoutes !== undefined) app.route('/admin/v1', deps.adminRoutes);
  // The panel, after the API so `/admin/v1` is never shadowed, behind the session middleware above.
  // Default: the server-rendered panel of `@livesearch-bridge/admin-ui`, loaded on first use and reaching the API in
  // process. The panel gets a copy of the request (the CSRF check already read the body, as text) and finds this
  // request's context through it.
  if (panel !== undefined) {
    if (deps.panel !== undefined) {
      app.route('/admin', deps.panel);
    } else {
      const outer = new WeakMap<Request, Context<AppEnv>>();
      const of = (c: Context): Context<AppEnv> => {
        const found = outer.get(c.req.raw);
        if (found === undefined) throw new Error('panel request without its context');
        return found;
      };
      let root: Hono | undefined;
      const servePanel = async (c: Context<AppEnv>): Promise<Response> => {
        // An `/admin/v1` path the API did not answer is the API's 404, never a panel page.
        if (c.req.path === '/admin/v1' || c.req.path.startsWith('/admin/v1/'))
          return httpError(c, 404, 'LB_NOT_FOUND', 'Not found.');
        const mod = await panel.loadUi();
        if (mod === undefined) return httpError(c, 503, 'unavailable', 'The admin panel is not available.');
        root ??= new Hono().route(
          '/admin',
          mod.createAdminUi({
            panel: (inner) => of(inner).get('panel'),
            api: (inner, method, path, body) =>
              callAdminApi(of(inner), method, path.replace(/^\/admin\/v1(?=\/)/, ''), body),
            publicUrl: panel.settings.publicUrl,
            version: deps.version,
            now: () => deps.clock.now(),
            oauth: oauth !== undefined,
          }),
        );
        const unsafe = c.req.method !== 'GET' && c.req.method !== 'HEAD';
        const forwarded = new Request(c.req.url, {
          method: c.req.method,
          headers: c.req.raw.headers,
          ...(unsafe ? { body: await c.req.text() } : {}),
        });
        outer.set(forwarded, c);
        return root.fetch(forwarded);
      };
      app.all('/admin', servePanel);
      app.all('/admin/*', servePanel);
    }
  }

  app.notFound((c) => httpError(c, 404, 'LB_NOT_FOUND', 'Not found.'));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    deps.logger.error('unhandled error', {
      requestId: c.get('requestId'),
      error: error instanceof Error ? error.name : typeof error,
    });
    return httpError(c, 500, 'LB_INTERNAL', `Internal error. Reference: ${c.get('requestId')}.`);
  });
  return app;
}

/**
 * The `WWW-Authenticate` value of a 401 on `path`. While OAuth is on, `/mcp/{workspace}` points at its protected
 * resource metadata (RFC 9728) and says `invalid_token` when a token was presented; otherwise plain `Bearer`.
 */
export function challengeFor(oauth: OAuthRuntime | undefined, path: string, presented: boolean): string {
  if (oauth === undefined) return 'Bearer';
  const m = /^\/mcp\/([^/]+)$/.exec(path);
  const name = m?.[1];
  if (name === undefined || !isWorkspaceName(name)) return 'Bearer';
  return bearerChallenge(oauth.issuer, name, presented);
}

function bearerAuth(
  deps: AppDeps,
  requiredScope: TokenScope,
  oauth: OAuthRuntime | undefined,
): import('hono').MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const now = deps.clock.now();
    const header = c.req.header('authorization');
    // An OAuth access token reaches `/mcp/*` only (ADR-0019); its workspace binding is checked by the MCP route.
    let reason: string;
    if (oauth !== undefined && looksLikeAccessToken(header)) {
      const verified = await verifyAccessToken(deps.storage, header, now);
      if (verified.ok) {
        c.set('principal', { user: verified.user, via: 'oauth', connection: verified.connection });
        return next();
      }
      reason = verified.reason;
    } else {
      const result = await authenticate(deps.storage, header, now, { requiredScope });
      if (result.ok) {
        c.set('principal', {
          user: result.user,
          via: 'token',
          token: result.token,
          issuerTrusted: result.issuerTrusted,
        });
        return next();
      }
      reason = result.reason;
    }
    // One generic answer for every reason (missing, malformed, unknown, expired, revoked, disabled). Only a guess (a
    // malformed, unknown or wrong token) counts against the failure throttle: an expired or revoked token whose digest
    // matched is routine (access tokens expire hourly), and a client address shared by many people (a hosted client's
    // egress) must not be throttled for it.
    const guessed = reason === 'malformed' || reason === 'unknown' || reason === 'mismatch';
    const client = c.get('clientAddress');
    const wait = guessed ? await deps.throttle.fail(client, now) : 0;
    if (wait > 0) {
      return httpError(c, 429, 'rate_limited', 'Too many failed attempts. Try again later.', {
        'Retry-After': String(wait),
      });
    }
    const presented = header !== undefined && header !== '';
    return httpError(c, 401, 'unauthorized', 'Authentication required.', {
      'WWW-Authenticate': challengeFor(oauth, new URL(c.req.url).pathname, presented),
    });
  };
}
