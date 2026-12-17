// SPDX-License-Identifier: Apache-2.0
// The OAuth 2.1 authorization server (ADR-0019): discovery documents, the authorization endpoint with its consent page,
// the token, revocation and registration endpoints. Only mounted while `LB_OAUTH=on`.
//
// Anonymous endpoints (`/oauth/token`, `/oauth/revoke`, `/oauth/register`) take a unit from the OAuth rate limiter
// before any storage access, and every refusal of an unverified client first counts against the failure throttle: past
// either, the answer is a 429 and nothing is written (T46, P6-06). The authorization endpoint touches storage and the
// network (a CIMD fetch) only for a person with a panel session.
import {
  authenticateClient,
  authorizationClientId,
  authorizationCodeRedirect,
  authorizationErrorRedirect,
  authorizationServerMetadata,
  constantTimeEqual,
  type EffectiveAccess,
  generateAuthorizationCode,
  generateClientSecret,
  generateDcrClientId,
  generateOAuthToken,
  hashOAuthSecret,
  isAuthorizationCodeShape,
  isWorkspaceName,
  loadSession,
  OAUTH_ACCESS_TTL_MS,
  OAUTH_ACCESS_TTL_SECONDS,
  OAUTH_CODE_TTL_MS,
  OAUTH_CONNECTION_MAX_MS,
  OAUTH_MAX_BODY_BYTES,
  OAUTH_MAX_CONNECTIONS_PER_USER,
  OAUTH_MAX_DCR_CLIENTS,
  OAUTH_REFRESH_IDLE_MS,
  OAUTH_REFRESH_REUSE_GRACE_MS,
  OAUTH_SCOPE,
  type OAuthAuthorizationRequest,
  type OAuthClientMetadata,
  parseOAuthToken,
  protectedResourceMetadata,
  readClientCredentials,
  redirectDisplayHost,
  registrationResponse,
  resolveAccess,
  type SessionCheck,
  validateAuthorizationRequest,
  validateRegistration,
  verifyPkceS256,
  workspaceFromResource,
} from '@livesearch-bridge/auth';
import { isScopeName, uuidV4 } from '@livesearch-bridge/core';
import {
  type NewAuditRow,
  type OAuthClientRow,
  type OAuthConnectionRow,
  type OAuthTokenRow,
  StorageGuardError,
  type UserRow,
} from '@livesearch-bridge/storage';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { checkCsrf } from '../csrf.ts';
import type { AppDeps } from '../deps.ts';
import type { AppEnv } from '../env.ts';
import { authAudit, errorPage, htmlPage, type IdentityRuntime, readCookie, recordAuth } from '../identity.ts';
import { builtInConsentPage, type ConsentPageInput } from './pages.ts';
import type { OAuthRuntime } from './runtime.ts';

type Ctx = Context<AppEnv>;

/** Where a person manages their connected apps (the panel's screen). */
export const CONNECTIONS_HREF = '/admin/connections';

/** The paths anyone may call from any origin (CORS `*`, no credentials). */
export const OAUTH_CORS_PATHS: readonly string[] = Object.freeze([
  '/.well-known/oauth-authorization-server',
  '/oauth/token',
  '/oauth/revoke',
  '/oauth/register',
]);
const PRM_PREFIX = '/.well-known/oauth-protected-resource/';

/** True for the five anonymous endpoints that answer browser-based clients of any origin. */
export const isOAuthCorsPath = (path: string): boolean =>
  OAUTH_CORS_PATHS.includes(path) || path.startsWith(PRM_PREFIX);

/** Headers of every answer of the token, revocation and registration endpoints (RFC 6749 §5.1). */
const NO_STORE: Readonly<Record<string, string>> = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
/** Discovery documents depend on configuration and the DCR switch only. */
const DISCOVERY_CACHE = 'public, max-age=60';

/** The authorization request parameters the consent form posts back. */
const AUTHORIZE_FIELDS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'resource',
  'scope',
] as const;

const FORM_TYPE = /^application\/x-www-form-urlencoded\s*(;|$)/i;
const JSON_TYPE = /^application\/json\s*(;|$)/i;

type OAuthErrorStatus = 400 | 401 | 403 | 404 | 413 | 415 | 429 | 500 | 503;

function oauthError(
  c: Ctx,
  status: OAuthErrorStatus,
  error: string,
  description: string,
  headers: Record<string, string> = {},
): Response {
  return c.json({ error, error_description: description }, status, { ...NO_STORE, ...headers });
}

interface AuditInput {
  readonly name: string;
  readonly outcome?: string;
  readonly userId?: string | null;
  readonly sessionId?: string | null;
  readonly workspaceId?: string | null;
  readonly connectionId?: string | null;
  readonly target?: string | null;
  readonly argNames?: readonly string[];
}

/** An `auth` audit row of an OAuth event, with the workspace and connection when known. */
function oauthAudit(c: Ctx, deps: Pick<AppDeps, 'clock'>, a: AuditInput): NewAuditRow {
  return {
    ...authAudit(c, deps, {
      name: a.name,
      outcome: a.outcome ?? 'ok',
      userId: a.userId ?? null,
      sessionId: a.sessionId ?? null,
      target: a.target ?? null,
      argNames: a.argNames ?? [],
    }),
    workspaceId: a.workspaceId ?? null,
    connectionId: a.connectionId ?? null,
  };
}

/** The effective access of a user to a workspace, as `/mcp/{workspace}` would resolve it; undefined if none. */
export async function effectiveAccess(
  deps: AppDeps,
  userId: string,
  workspace: string,
  now: number,
): Promise<EffectiveAccess | undefined> {
  if (!isScopeName(workspace)) return undefined;
  const resolved = resolveAccess(await deps.storage.loadAccess(userId, workspace), {
    now,
    tools: deps.tools,
    hardCallBudget: Math.min(deps.limits.callBudget, deps.requestBudget ?? Number.POSITIVE_INFINITY),
  });
  return resolved.ok ? resolved.access : undefined;
}

/** What `/.well-known/*` serves. */
export function wellKnownRoutes(ort: OAuthRuntime): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get('/oauth-authorization-server', async (c) =>
    c.json(authorizationServerMetadata(ort.issuer, { dcr: await ort.dcrEnabled(), cimd: ort.cimd }), 200, {
      'Cache-Control': DISCOVERY_CACHE,
    }),
  );
  // RFC 9728: the same answer for any valid name, so it says nothing about which workspaces exist (T18).
  app.get('/oauth-protected-resource/mcp/:workspace', (c) => {
    const name = c.req.param('workspace');
    if (!isWorkspaceName(name)) return oauthError(c, 404, 'not_found', 'Not found.');
    return c.json(protectedResourceMetadata(ort.issuer, name), 200, { 'Cache-Control': DISCOVERY_CACHE });
  });
  return app;
}

interface Prepared {
  readonly client: OAuthClientMetadata;
  readonly request: OAuthAuthorizationRequest;
  readonly access: EffectiveAccess;
  readonly atCap: boolean;
  readonly replaces: boolean;
}

/** `/oauth/*`. */
export function oauthRoutes(deps: AppDeps, rt: IdentityRuntime, ort: OAuthRuntime): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { storage, clock } = deps;
  const bytes = (n: number): Uint8Array => deps.random.bytes(n);
  const iss = ort.issuer;

  app.onError((error, c) => {
    deps.logger.error('oauth request failed', {
      requestId: c.get('requestId'),
      error: error instanceof Error ? error.name : typeof error,
    });
    return c.req.path === '/oauth/authorize'
      ? errorPage(c, rt, 500, 'Internal error')
      : oauthError(c, 500, 'server_error', `Internal error. Reference: ${c.get('requestId')}.`);
  });

  // Every endpoint here takes small form or JSON bodies.
  app.use(
    '*',
    bodyLimit({
      maxSize: OAUTH_MAX_BODY_BYTES,
      onError: (c) =>
        oauthError(c as never, 413, 'invalid_request', 'The request body is larger than 16 KiB.'),
    }),
  );

  // ---- shared pieces

  const currentSession = (c: Ctx): Promise<SessionCheck> =>
    loadSession(storage, readCookie(c, rt.cookies.session), clock, rt.settings.sessionTimeouts);

  /** A refusal of an unverified client: counted by the failure throttle before anything is written (T46). */
  async function refuse(
    c: Ctx,
    status: OAuthErrorStatus,
    error: string,
    description: string,
    audit: { readonly name: string; readonly reason: string },
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const wait = await deps.throttle.fail(c.get('clientAddress'), clock.now());
    if (wait > 0) {
      return oauthError(c, 429, 'temporarily_unavailable', 'Too many failed requests. Try again later.', {
        'Retry-After': String(wait),
      });
    }
    await recordAuth(c, deps, { name: audit.name, outcome: audit.reason });
    return oauthError(c, status, error, description, headers);
  }

  /** One unit of each named bucket, before any storage access; the 429, or undefined. */
  async function limited(
    c: Ctx,
    classes: readonly ('oauth' | 'oauth-register')[],
  ): Promise<Response | undefined> {
    const address = c.get('clientAddress');
    const decision = await deps.rateLimiter.takeAll(
      classes.map((k) => `${k}:${address}`),
      1,
      clock.now(),
    );
    if (decision.ok) return undefined;
    return oauthError(c, 429, 'temporarily_unavailable', 'Too many requests. Try again shortly.', {
      'Retry-After': String(decision.retryAfterSeconds),
    });
  }

  /** The form of a token or revocation request; undefined when it is not one. */
  async function readForm(c: Ctx): Promise<URLSearchParams | undefined> {
    if (!FORM_TYPE.test(c.req.header('content-type') ?? '')) return undefined;
    try {
      return new URLSearchParams(await c.req.text());
    } catch {
      return undefined;
    }
  }

  /** Each parameter at most once (RFC 6749 §3.2); a repeated one makes the request invalid. */
  const single = (form: URLSearchParams, name: string): string | undefined | null => {
    const all = form.getAll(name);
    return all.length > 1 ? null : all[0];
  };

  /** The authenticated client of a token or revocation request, or the refusal. */
  async function authenticatedClient(
    c: Ctx,
    form: URLSearchParams,
    endpoint: 'token' | 'revoke',
  ): Promise<OAuthClientRow | Response> {
    const authorization = c.req.header('authorization');
    const creds = readClientCredentials(authorization, form);
    const basic = authorization !== undefined && /^Basic /i.test(authorization);
    const challenge = basic ? { 'WWW-Authenticate': 'Basic realm="oauth"' } : {};
    const fail = (reason: string): Promise<Response> =>
      refuse(
        c,
        401,
        'invalid_client',
        'Client authentication failed.',
        { name: `oauth.${endpoint}.denied`, reason },
        challenge,
      );
    if (!creds.ok) return fail(`client_${creds.reason}`);
    const row = await storage.getOAuthClient(creds.credentials.clientId);
    const ok = await authenticateClient(
      {
        clientId: row?.id ?? creds.credentials.clientId,
        authMethod: row?.authMethod ?? 'client_secret_post',
        secretHash: row?.secretHash ?? null,
      },
      creds.credentials,
    );
    if (row === undefined) return fail('client_unknown');
    if (!ok) return fail('client_auth');
    return row;
  }

  /** A fresh access and refresh token row pair for a connection. */
  async function tokenPair(
    connection: Pick<OAuthConnectionRow, 'id' | 'expiresAt'>,
    now: number,
  ): Promise<{
    access: OAuthTokenRow;
    refresh: OAuthTokenRow;
    accessToken: string;
    refreshToken: string;
  }> {
    const a = await generateOAuthToken('access', bytes);
    const r = await generateOAuthToken('refresh', bytes);
    const base = {
      connectionId: connection.id,
      createdAt: now,
      rotatedAt: null,
      replacedBy: null,
      revokedAt: null,
    };
    return {
      access: {
        ...base,
        id: uuidV4(deps.random),
        kind: 'access',
        prefix: a.prefix,
        hash: a.hash,
        expiresAt: Math.min(now + OAUTH_ACCESS_TTL_MS, connection.expiresAt),
      },
      // A refresh token lives 30 days (the idle limit), never past the connection's absolute end.
      refresh: {
        ...base,
        id: uuidV4(deps.random),
        kind: 'refresh',
        prefix: r.prefix,
        hash: r.hash,
        expiresAt: Math.min(now + OAUTH_REFRESH_IDLE_MS, connection.expiresAt),
      },
      accessToken: a.token,
      refreshToken: r.token,
    };
  }

  const tokenAnswer = (
    c: Ctx,
    accessToken: string,
    refreshToken: string,
    accessExpiresAt: number,
    now: number,
  ) =>
    c.json(
      {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: Math.max(
          1,
          Math.min(OAUTH_ACCESS_TTL_SECONDS, Math.floor((accessExpiresAt - now) / 1000)),
        ),
        refresh_token: refreshToken,
        scope: OAUTH_SCOPE,
      },
      200,
      NO_STORE,
    );

  // ---- the authorization endpoint

  /** Resolves and validates an authorization request for a signed-in person: a page or redirect, or what to show. */
  async function prepare(
    c: Ctx,
    params: URLSearchParams,
    user: UserRow,
    sessionId: string,
  ): Promise<Response | Prepared> {
    const now = clock.now();
    const denied = (reason: string, target: string | null = null): Promise<void> =>
      recordAuth(c, deps, {
        name: 'oauth.authorize.denied',
        outcome: reason,
        userId: user.id,
        sessionId,
        target,
      });
    const id = authorizationClientId(params);
    if (typeof id !== 'string') {
      await denied('client_id_missing');
      return errorPage(c, rt, 400, 'This connection request is not valid');
    }
    const resolved = await ort.resolveClient(id);
    if (!resolved.ok) {
      await denied(resolved.reason);
      return errorPage(c, rt, 400, 'This application could not be verified');
    }
    const v = validateAuthorizationRequest(params, { issuer: iss, client: resolved.client });
    if (v.kind === 'fatal') {
      await denied(v.reason);
      return errorPage(c, rt, 400, 'This connection request is not valid');
    }
    if (v.kind === 'redirect-error') {
      await denied(v.error);
      return c.redirect(
        authorizationErrorRedirect(v.redirectUri, {
          error: v.error,
          description: v.description,
          ...(v.state === undefined ? {} : { state: v.state }),
          iss,
        }),
        303,
      );
    }
    // A missing workspace and a missing grant look the same, and never redirect: the client learns nothing.
    const access = await effectiveAccess(deps, user.id, v.request.workspace, now);
    if (access === undefined) {
      await denied('no_access');
      return errorPage(c, rt, 403, 'You have no access to this workspace');
    }
    const [live, existing] = await Promise.all([
      storage.countLiveOAuthConnections(user.id, now),
      storage.findLiveOAuthConnection(user.id, resolved.client.clientId, access.workspace.id, now),
    ]);
    const replaces = existing !== undefined;
    return {
      client: resolved.client,
      request: v.request,
      access,
      replaces,
      atCap: !replaces && live >= OAUTH_MAX_CONNECTIONS_PER_USER,
    };
  }

  function consentPage(c: Ctx, p: Prepared, csrfToken: string): Response {
    const { client, request } = p;
    const fields: Array<readonly [string, string]> = [
      ['response_type', 'code'],
      ['client_id', client.clientId],
      ['redirect_uri', request.redirectUri],
      ['code_challenge', request.codeChallenge],
      ['code_challenge_method', 'S256'],
      ...(request.state === undefined ? [] : [['state', request.state] as const]),
      ['resource', request.resource],
      ['scope', OAUTH_SCOPE],
    ];
    const input: ConsentPageInput = {
      requestId: c.get('requestId'),
      csrfToken,
      clientName: client.name,
      clientOrigin: client.kind === 'cimd' ? new URL(client.clientId).host : 'a registered client',
      clientKind: client.kind,
      redirectHost: redirectDisplayHost(request.redirectUri),
      workspace: request.workspace,
      tools: p.access.tools.map((t) => t.name),
      replaces: p.replaces,
      atCap: p.atCap,
      maxConnections: OAUTH_MAX_CONNECTIONS_PER_USER,
      connectionsHref: CONNECTIONS_HREF,
      fields,
    };
    const render = rt.pages.consent ?? builtInConsentPage;
    // No `form-action`: the answer to the post redirects to the client.
    return htmlPage(c, render(input), 200, false);
  }

  app.get('/authorize', async (c) => {
    await rt.loadUi();
    const url = new URL(c.req.url);
    if (typeof authorizationClientId(url.searchParams) !== 'string')
      return errorPage(c, rt, 400, 'This connection request is not valid');
    const check = await currentSession(c);
    if (!check.ok) {
      // No storage write and no fetch for an anonymous request: off to sign-in, which brings the person back here.
      const next = `/oauth/authorize${url.search}`;
      if (next.length > 2048) return errorPage(c, rt, 400, 'This connection request is too long');
      return c.redirect(`/auth/login?next=${encodeURIComponent(next)}`, 303);
    }
    const p = await prepare(c, url.searchParams, check.user, check.session.id);
    if (p instanceof Response) return p;
    return consentPage(c, p, check.session.csrf);
  });

  app.post('/authorize', async (c) => {
    await rt.loadUi();
    const check = await currentSession(c);
    if (!check.ok) return errorPage(c, rt, 401, 'Sign in required');
    const { session, user } = check;
    const csrf = await checkCsrf(c, session.csrf, rt.origin);
    if (!csrf.ok) {
      await recordAuth(c, deps, {
        name: 'csrf.denied',
        outcome: csrf.failure,
        userId: user.id,
        sessionId: session.id,
        target: 'oauth',
      });
      return errorPage(c, rt, 403, 'Request refused');
    }
    const params = new URLSearchParams();
    for (const name of AUTHORIZE_FIELDS) {
      const value = csrf.form[name];
      if (value !== undefined) params.set(name, value);
    }
    const decision = csrf.form['decision'];
    if (decision !== 'allow' && decision !== 'deny') return errorPage(c, rt, 400, 'Choose Allow or Deny');
    // Everything is checked again: the form is the person's, but its fields came through the browser.
    const p = await prepare(c, params, user, session.id);
    if (p instanceof Response) return p;
    const { client, request, access } = p;
    const now = clock.now();
    if (decision === 'deny') {
      await recordAuth(c, deps, {
        name: 'oauth.denied',
        outcome: 'access_denied',
        userId: user.id,
        sessionId: session.id,
        target: client.clientId,
      });
      return c.redirect(
        authorizationErrorRedirect(request.redirectUri, {
          error: 'access_denied',
          description: 'The person did not allow the connection.',
          ...(request.state === undefined ? {} : { state: request.state }),
          iss,
        }),
        303,
      );
    }
    if (p.atCap) return consentPage(c, p, session.csrf);
    const code = await generateAuthorizationCode(bytes);
    const clientRow: OAuthClientRow | undefined =
      client.kind === 'cimd'
        ? {
            id: client.clientId,
            kind: 'cimd',
            name: client.name,
            redirectUris: client.redirectUris,
            authMethod: 'none',
            secretHash: null,
            createdAt: now,
            updatedAt: now,
            lastUsedAt: null,
          }
        : undefined;
    await storage.insertOAuthCode(
      {
        hash: code.hash,
        clientId: client.clientId,
        userId: user.id,
        workspaceId: access.workspace.id,
        redirectUri: request.redirectUri,
        resource: request.resource,
        challenge: request.codeChallenge,
        createdAt: now,
        expiresAt: now + OAUTH_CODE_TTL_MS,
      },
      {
        ...(clientRow === undefined ? {} : { client: clientRow }),
        audit: {
          audit: oauthAudit(c, deps, {
            name: 'oauth.consent',
            userId: user.id,
            sessionId: session.id,
            workspaceId: access.workspace.id,
            target: client.clientId,
          }),
        },
      },
    );
    return c.redirect(
      authorizationCodeRedirect(request.redirectUri, {
        code: code.value,
        ...(request.state === undefined ? {} : { state: request.state }),
        iss,
      }),
      303,
    );
  });

  // ---- the token endpoint

  app.post('/token', async (c) => {
    const throttled = await limited(c, ['oauth']);
    if (throttled !== undefined) return throttled;
    const form = await readForm(c);
    if (form === undefined) {
      return refuse(c, 400, 'invalid_request', 'Send the request as application/x-www-form-urlencoded.', {
        name: 'oauth.token.denied',
        reason: 'content_type',
      });
    }
    const client = await authenticatedClient(c, form, 'token');
    if (client instanceof Response) return client;
    const grant = single(form, 'grant_type');
    const invalidGrant = (reason: string, description: string): Promise<Response> =>
      refuse(c, 400, 'invalid_grant', description, { name: 'oauth.token.denied', reason });
    const now = clock.now();

    if (grant === 'authorization_code') {
      const code = single(form, 'code');
      const verifier = single(form, 'code_verifier');
      const redirectUri = single(form, 'redirect_uri');
      const resource = single(form, 'resource');
      if (redirectUri === null || resource === null || verifier === null || code === null)
        return refuse(c, 400, 'invalid_request', 'A parameter was sent more than once.', {
          name: 'oauth.token.denied',
          reason: 'repeated',
        });
      if (!isAuthorizationCodeShape(code)) return invalidGrant('code_malformed', 'The code is not valid.');
      const hash = await hashOAuthSecret(code);
      const row = await storage.consumeOAuthCode(hash, now);
      if (row === undefined) {
        // A code presented again: the connection it created is revoked (OAuth 2.1 §4.1.3). Writes only when one exists.
        const revoked = await storage.revokeOAuthConnectionByCode(hash, now, {
          audit: oauthAudit(c, deps, { name: 'oauth.code.reused', outcome: 'code-reuse', target: client.id }),
        });
        return invalidGrant(
          revoked > 0 ? 'code_reused' : 'code_unknown',
          'The code is not valid, was used or has expired.',
        );
      }
      if (row.clientId !== client.id)
        return invalidGrant('code_client', 'The code was issued to another client.');
      if (redirectUri !== undefined && redirectUri !== row.redirectUri)
        return invalidGrant('redirect_uri', 'redirect_uri does not match the authorization request.');
      if (resource !== undefined && workspaceFromResource(iss, resource) === undefined)
        return refuse(c, 400, 'invalid_target', 'resource is not a workspace of this server.', {
          name: 'oauth.token.denied',
          reason: 'resource',
        });
      if (resource !== undefined && `${iss}/mcp/${workspaceFromResource(iss, resource)}` !== row.resource)
        return invalidGrant('resource', 'resource does not match the authorization request.');
      if (!(await verifyPkceS256(verifier, row.challenge)))
        return invalidGrant('pkce', 'The code verifier does not match the code challenge.');
      const connection: OAuthConnectionRow = {
        id: uuidV4(deps.random),
        userId: row.userId,
        clientId: client.id,
        workspaceId: row.workspaceId,
        clientName: client.name,
        createdAt: now,
        lastUsedAt: null,
        expiresAt: now + OAUTH_CONNECTION_MAX_MS,
        revokedAt: null,
        revokedReason: null,
        codeHash: hash,
      };
      const pair = await tokenPair(connection, now);
      const result = await storage.exchangeOAuthCode({
        connection,
        access: pair.access,
        refresh: pair.refresh,
        cap: OAUTH_MAX_CONNECTIONS_PER_USER,
        now,
        audit: oauthAudit(c, deps, {
          name: 'oauth.connect',
          userId: row.userId,
          workspaceId: row.workspaceId,
          connectionId: connection.id,
          target: client.id,
        }),
      });
      if (!result.ok) {
        return result.reason === 'cap'
          ? invalidGrant(
              'cap',
              `This account already has ${OAUTH_MAX_CONNECTIONS_PER_USER} connected apps. Disconnect one, then connect again.`,
            )
          : invalidGrant('user', 'The code is not valid, was used or has expired.');
      }
      return tokenAnswer(c, pair.accessToken, pair.refreshToken, pair.access.expiresAt, now);
    }

    if (grant === 'refresh_token') {
      const text = single(form, 'refresh_token');
      const resource = single(form, 'resource');
      if (text === null || resource === null)
        return refuse(c, 400, 'invalid_request', 'A parameter was sent more than once.', {
          name: 'oauth.token.denied',
          reason: 'repeated',
        });
      const parsed = text === undefined ? undefined : parseOAuthToken(text);
      const found = parsed === undefined ? undefined : await storage.findOAuthToken(parsed.prefix);
      const digest = await hashOAuthSecret(text ?? '');
      const equal = constantTimeEqual(digest, found?.token.hash ?? '0'.repeat(64));
      const bad = (reason: string): Promise<Response> =>
        invalidGrant(reason, 'The refresh token is not valid, was revoked or has expired.');
      if (parsed === undefined || parsed.kind !== 'refresh' || found === undefined)
        return bad('refresh_unknown');
      if (!equal) return bad('refresh_mismatch');
      const { token, connection, user } = found;
      if (token.kind !== 'refresh' || connection.clientId !== client.id) return bad('refresh_client');
      if (token.expiresAt <= now || connection.expiresAt <= now) return bad('refresh_expired');
      if (token.revokedAt !== null || connection.revokedAt !== null) return bad('refresh_revoked');
      if (user.disabledAt !== null) return bad('user_disabled');
      if (token.rotatedAt !== null) {
        // A client that raced itself presents the token it just used: refused, nothing revoked. Later, it is reuse.
        if (now - token.rotatedAt <= OAUTH_REFRESH_REUSE_GRACE_MS) return bad('refresh_race');
        await storage.revokeOAuthConnection(connection.id, 'refresh-reuse', now, {
          audit: oauthAudit(c, deps, {
            name: 'oauth.refresh.reused',
            outcome: 'refresh-reuse',
            userId: user.id,
            workspaceId: connection.workspaceId,
            connectionId: connection.id,
            target: client.id,
          }),
        });
        return bad('refresh_reused');
      }
      if (resource !== undefined) {
        const name = workspaceFromResource(iss, resource);
        const workspace = name === undefined ? undefined : await storage.getWorkspace(connection.workspaceId);
        if (workspace === undefined || workspace.name !== name)
          return refuse(c, 400, 'invalid_target', 'resource is not the workspace of this connection.', {
            name: 'oauth.token.denied',
            reason: 'resource',
          });
      }
      const pair = await tokenPair(connection, now);
      const won = await storage.rotateOAuthRefresh({
        refreshId: token.id,
        access: pair.access,
        refresh: pair.refresh,
        now,
      });
      if (!won) return bad('refresh_race');
      return tokenAnswer(c, pair.accessToken, pair.refreshToken, pair.access.expiresAt, now);
    }

    return refuse(
      c,
      400,
      'unsupported_grant_type',
      'grant_type must be authorization_code or refresh_token.',
      { name: 'oauth.token.denied', reason: 'grant_type' },
    );
  });

  // ---- revocation (RFC 7009)

  app.post('/revoke', async (c) => {
    const throttled = await limited(c, ['oauth']);
    if (throttled !== undefined) return throttled;
    const form = await readForm(c);
    if (form === undefined) {
      return refuse(c, 400, 'invalid_request', 'Send the request as application/x-www-form-urlencoded.', {
        name: 'oauth.revoke.denied',
        reason: 'content_type',
      });
    }
    const client = await authenticatedClient(c, form, 'revoke');
    if (client instanceof Response) return client;
    const text = single(form, 'token');
    if (text === null || text === undefined || text === '')
      return refuse(c, 400, 'invalid_request', 'token is required.', {
        name: 'oauth.revoke.denied',
        reason: 'token_missing',
      });
    const parsed = parseOAuthToken(text);
    const found = parsed === undefined ? undefined : await storage.findOAuthToken(parsed.prefix);
    const digest = await hashOAuthSecret(text);
    const equal = constantTimeEqual(digest, found?.token.hash ?? '0'.repeat(64));
    // RFC 7009 §2.2: an unknown or foreign token is answered like a revoked one.
    if (
      found !== undefined &&
      equal &&
      found.connection.clientId === client.id &&
      found.connection.revokedAt === null
    ) {
      const now = clock.now();
      await storage.revokeOAuthConnection(found.connection.id, 'client', now, {
        audit: oauthAudit(c, deps, {
          name: 'oauth.revoke',
          userId: found.user.id,
          workspaceId: found.connection.workspaceId,
          connectionId: found.connection.id,
          target: client.id,
        }),
      });
    }
    return c.body(null, 200, NO_STORE);
  });

  // ---- dynamic client registration (RFC 7591), only while the owner's switch is on

  app.post('/register', async (c) => {
    if (!(await ort.dcrEnabled())) return oauthError(c, 404, 'not_found', 'Not found.');
    const throttled = await limited(c, ['oauth', 'oauth-register']);
    if (throttled !== undefined) return throttled;
    const invalid = (error: string, description: string, reason: string): Promise<Response> =>
      refuse(c, 400, error, description, { name: 'oauth.register.denied', reason });
    if (!JSON_TYPE.test(c.req.header('content-type') ?? ''))
      return invalid('invalid_client_metadata', 'Send the registration as application/json.', 'content_type');
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return invalid('invalid_client_metadata', 'The registration is not valid JSON.', 'json');
    }
    const checked = validateRegistration(body);
    if (!checked.ok) return invalid(checked.error, checked.description, checked.error);
    const now = clock.now();
    const id = generateDcrClientId(bytes);
    const secret = checked.request.authMethod === 'none' ? undefined : await generateClientSecret(bytes);
    try {
      await storage.registerOAuthClient(
        {
          id,
          kind: 'dcr',
          name: checked.request.name,
          redirectUris: checked.request.redirectUris,
          authMethod: checked.request.authMethod,
          secretHash: secret?.hash ?? null,
          createdAt: now,
          updatedAt: now,
          lastUsedAt: null,
        },
        OAUTH_MAX_DCR_CLIENTS,
        { audit: oauthAudit(c, deps, { name: 'oauth.register', target: id }) },
      );
    } catch (error) {
      if (error instanceof StorageGuardError) {
        deps.logger.warn('oauth client registration refused: the registered client cap is reached', {
          requestId: c.get('requestId'),
        });
        return oauthError(
          c,
          503,
          'temporarily_unavailable',
          'This server holds as many registered clients as it allows. Ask its owner.',
        );
      }
      throw error;
    }
    return c.json(
      registrationResponse({
        clientId: id,
        issuedAt: now,
        request: checked.request,
        ...(secret === undefined ? {} : { clientSecret: secret.value }),
      }),
      201,
      NO_STORE,
    );
  });

  app.all('*', (c) => oauthError(c, 404, 'not_found', 'Not found.'));
  return app;
}
