// SPDX-License-Identifier: Apache-2.0
// The sign-in routes, mounted at `/auth` (ADR-0017). Every outcome writes an `auth` audit row with our own reason code,
// never provider text. Pages go through the `AuthPageRenderer`. State-changing requests pass the CSRF layers of
// `csrf.ts`; the provider callbacks are `GET`s and are protected by `state` and the binding cookie instead.
import {
  authenticate,
  cleanSetupCode,
  decideLogin,
  finishLogin,
  hashSetupCode,
  IdentityError,
  type IdentityErrorCode,
  type IdentityProvider,
  isIdentityError,
  LOGIN_TTL_MS,
  loadSession,
  looksLikeSetupCode,
  MAX_SESSIONS_PER_USER,
  newSession,
  RECENT_AUTH_WINDOW_MS,
  type SessionCheck,
  safeNext,
  startLogin,
  type VerifiedIdentity,
} from '@livesearch-bridge/auth';
import type { IdentityRow, LoginTransactionRow, UserRow } from '@livesearch-bridge/storage';
import { StorageConflictError, StorageGuardError } from '@livesearch-bridge/storage';
import { type Context, Hono } from 'hono';
import { checkCsrf } from './csrf.ts';
import type { AppDeps } from './deps.ts';
import type { AppEnv } from './env.ts';
import {
  authAudit,
  dropCookie,
  errorPage,
  formToken,
  htmlPage,
  type IdentityRuntime,
  newId,
  putCookie,
  readCookie,
  recordAuth,
} from './identity.ts';

type Ctx = Context<AppEnv>;
type Notice = 'signed_out' | 'expired' | 'denied' | 'failed' | 'throttled';

/** Failures that are the provider's or the network's, not the person's. */
const UPSTREAM_CODES: ReadonlySet<IdentityErrorCode> = new Set(['idp_unavailable']);
const MAX_CODE_CHARS = 2048;

/** A display name from a provider claim: printable, short, never empty. */
function displayNameOf(identity: VerifiedIdentity): string {
  const cleaned = (identity.displayName ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const name = cleaned === '' ? (identity.email.split('@')[0] ?? identity.email) : cleaned;
  return name.slice(0, 100);
}

export function authRoutes(deps: AppDeps, rt: IdentityRuntime): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { storage, clock } = deps;
  const settings = rt.settings;
  const redirectUri = (id: string): string => `${rt.origin}/auth/callback/${id}`;

  app.onError((error, c) => {
    deps.logger.error('auth request failed', {
      requestId: c.get('requestId'),
      error: error instanceof Error ? error.name : typeof error,
    });
    return errorPage(c, rt, 500, 'Internal error');
  });

  // ---- shared pieces

  const currentSession = (c: Ctx): Promise<SessionCheck> =>
    loadSession(storage, readCookie(c, rt.cookies.session), clock, settings.sessionTimeouts);

  const signInPage = (
    c: Ctx,
    status: 200 | 400 | 401 | 403 | 429 | 502,
    notice: Notice | undefined,
    next = '/admin',
  ): Response =>
    htmlPage(
      c,
      rt.pages.signIn({
        requestId: c.get('requestId'),
        providers: rt.links,
        next,
        tokenSignIn: settings.tokenSignIn,
        formToken: formToken(c, rt, deps),
        ...(notice === undefined ? {} : { notice }),
      }),
      status,
      false,
    );

  /** A refused sign-in: one generic page, our reason code in the audit row. */
  async function deny(
    c: Ctx,
    reason: string,
    options: {
      name?: string;
      status?: 400 | 401 | 403 | 429 | 502;
      notice?: Notice;
      userId?: string | null;
      target?: string | null;
    } = {},
  ): Promise<Response> {
    await recordAuth(c, deps, {
      name: options.name ?? 'login.denied',
      outcome: reason,
      userId: options.userId ?? null,
      target: options.target ?? null,
    });
    return signInPage(c, options.status ?? 403, options.notice ?? 'denied');
  }

  /**
   * A refusal of a client nobody has verified. Each costs the failure throttle (per client address, the Worker's
   * binding there) BEFORE any storage write: past its threshold the answer is a 429 with `Retry-After` and writes
   * nothing, so an anonymous flood cannot grow the audit log (T46).
   */
  async function denyAnonymous(
    c: Ctx,
    reason: string,
    options: Parameters<typeof deny>[2] = {},
  ): Promise<Response> {
    const wait = await throttled(c);
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      return signInPage(c, 429, 'throttled');
    }
    return deny(c, reason, options);
  }

  const denyIdentity = (c: Ctx, error: IdentityError, target: string): Promise<Response> =>
    denyAnonymous(c, error.code, {
      target,
      status: UPSTREAM_CODES.has(error.code) ? 502 : 400,
      notice: 'failed',
    });

  /** A request that failed the CSRF layers: the same budget as any anonymous refusal. */
  async function denyCsrf(c: Ctx, failure: string, target: string): Promise<Response> {
    const wait = await throttled(c);
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      return errorPage(c, rt, 429, 'Too many requests');
    }
    await recordAuth(c, deps, { name: 'csrf.denied', outcome: failure, target });
    return errorPage(c, rt, 403, 'Request refused');
  }

  /** The throttle of failed secrets typed into forms (tokens, setup codes); a non-zero answer is a 429. */
  async function throttled(c: Ctx): Promise<number> {
    return deps.throttle.fail(c.get('clientAddress'), clock.now());
  }

  /** Counts a sign-in start against the rate limiter; returns the refusal page, or undefined. */
  async function limited(c: Ctx): Promise<Response | undefined> {
    const decision = await deps.rateLimiter.take(`login:${c.get('clientAddress')}`, 1, clock.now());
    if (decision.ok) return undefined;
    c.header('Retry-After', String(decision.retryAfterSeconds));
    return signInPage(c, 429, 'throttled');
  }

  /** Creates the session of `user`, sets the cookie and sends the browser on. */
  async function startSession(
    c: Ctx,
    user: UserRow,
    provider: string,
    next: string,
    auditName = 'login.ok',
    extra: { tokenId?: string; authAt?: number } = {},
  ): Promise<Response> {
    const now = clock.now();
    const id = newId(deps);
    const made = await newSession(
      { random: deps.random },
      {
        userId: user.id,
        provider,
        now,
        ...(extra.tokenId === undefined ? {} : { tokenId: extra.tokenId }),
        ...(extra.authAt === undefined ? {} : { authAt: extra.authAt }),
      },
      settings.sessionTimeouts,
      id,
    );
    await storage.createSession(made.row, MAX_SESSIONS_PER_USER, now, {
      audit: authAudit(c, deps, { name: auditName, userId: user.id, sessionId: id, target: provider }),
    });
    putCookie(c, rt, rt.cookies.session, made.secret, Math.floor(settings.sessionTimeouts.absoluteMs / 1000));
    return c.redirect(safeNext(next), 303);
  }

  const identityRow = (userId: string, identity: VerifiedIdentity): IdentityRow => ({
    id: newId(deps),
    userId,
    provider: identity.provider,
    subject: identity.subject,
    createdAt: clock.now(),
  });

  /**
   * An Access assertion can be hours old: the session's `authAt` is its `iat`, not the moment it was presented, so
   * recent-auth actions ask for a fresh assertion. Other providers authenticated just now.
   */
  const authAtOf = (identity: VerifiedIdentity): { authAt?: number } =>
    identity.provider === 'cf-access' && identity.authenticatedAt !== undefined
      ? { authAt: identity.authenticatedAt }
      : {};

  /** The normal sign-in of a verified identity: policy, then bind or provision if the policy says so, then a session. */
  async function signInWith(c: Ctx, identity: VerifiedIdentity, next: string): Promise<Response> {
    const decision = await decideLogin(
      {
        findIdentity: (provider, subject) => storage.findIdentity(provider, subject),
        findUserByEmail: (email) => storage.findUserByEmail(email),
        hasIdentityFor: async (userId, provider) =>
          (await storage.listIdentities(userId)).some((i) => i.provider === provider),
      },
      identity,
      settings.policy,
    );
    if (!decision.ok) return deny(c, decision.reason, { target: identity.provider });
    try {
      if (decision.outcome === 'existing')
        return await startSession(c, decision.user, identity.provider, next, 'login.ok', authAtOf(identity));
      if (decision.outcome === 'link') {
        const row = identityRow(decision.user.id, identity);
        await storage.bindIdentity(row, {
          audit: authAudit(c, deps, { name: 'identity.bound', userId: decision.user.id, target: row.id }),
        });
        return await startSession(c, decision.user, identity.provider, next, 'login.ok', authAtOf(identity));
      }
      const user: UserRow = {
        id: newId(deps),
        email: identity.email,
        name: displayNameOf(identity),
        role: decision.role,
        disabledAt: null,
        createdAt: clock.now(),
      };
      await storage.provisionUser(user, identityRow(user.id, identity), {
        audit: authAudit(c, deps, { name: 'user.provisioned', userId: user.id, target: user.id }),
      });
      return await startSession(c, user, identity.provider, next, 'login.ok', authAtOf(identity));
    } catch (error) {
      // A concurrent sign-in created or bound the same row first; the next attempt finds it.
      if (error instanceof StorageConflictError || error instanceof StorageGuardError) {
        return deny(c, 'identity_conflict', { target: identity.provider });
      }
      throw error;
    }
  }

  /** A setup code, consumed in the same batch that binds the identity (or creates the first owner). */
  async function setupWith(
    c: Ctx,
    identity: VerifiedIdentity,
    setupHash: string,
    next: string,
  ): Promise<Response> {
    const now = clock.now();
    const code = await storage.findUsableSetupCode(setupHash, now);
    if (code === undefined)
      return deny(c, 'setup_invalid', { name: 'setup.denied', target: identity.provider });
    let target: UserRow | undefined;
    let newUser: UserRow | undefined;
    if (code.userId !== null) {
      target = await storage.getUser(code.userId);
    } else if ((await storage.listUsers()).length === 0) {
      newUser = {
        id: newId(deps),
        email: identity.email,
        name: displayNameOf(identity),
        role: 'owner',
        disabledAt: null,
        createdAt: now,
      };
    } else {
      const owners = (await storage.listPrivilegedWithoutIdentity(identity.provider)).filter(
        (u) => u.role === 'owner',
      );
      if (owners.length === 1) target = owners[0];
    }
    const user = newUser ?? target;
    if (user === undefined)
      return deny(c, 'setup_invalid', { name: 'setup.denied', target: identity.provider });
    const row = identityRow(user.id, identity);
    try {
      await storage.consumeSetupCode({
        hash: setupHash,
        now,
        identity: row,
        ...(newUser === undefined ? {} : { newUser }),
        audit: authAudit(c, deps, { name: 'setup.bound', userId: user.id, target: row.id, outcome: 'ok' }),
      });
    } catch (error) {
      if (error instanceof StorageGuardError) {
        return deny(c, 'setup_invalid', { name: 'setup.denied', userId: user.id, target: identity.provider });
      }
      if (error instanceof StorageConflictError) {
        return deny(c, 'identity_conflict', {
          name: 'setup.denied',
          userId: user.id,
          target: identity.provider,
        });
      }
      throw error;
    }
    return startSession(c, user, identity.provider, next);
  }

  /** Re-authentication finished at the provider: same person, and fresh when the provider can say. */
  async function reauthWith(
    c: Ctx,
    identity: VerifiedIdentity,
    expectedUserId: string,
    startedAt: number,
    next: string,
  ): Promise<Response> {
    const session = await currentSession(c);
    const found = await storage.findIdentity(identity.provider, identity.subject);
    const sameIdentity =
      session.ok &&
      found !== undefined &&
      found.user.id === expectedUserId &&
      session.user.id === expectedUserId;
    if (!sameIdentity || !session.ok) {
      await recordAuth(c, deps, {
        name: 'reauth.denied',
        outcome: 'reauth_mismatch',
        userId: expectedUserId,
        sessionId: session.ok ? session.session.id : null,
        target: identity.provider,
      });
      return errorPage(c, rt, 403, 'Sign-in did not match this session');
    }
    // A provider that can report when the person authenticated (`auth_time`, an assertion's `iat`) must say it was
    // after this re-authentication began; a missing value fails closed. GitHub has no such claim (ADR-0017).
    const canTell = identity.provider !== 'github';
    if (
      canTell
        ? identity.authenticatedAt === undefined || identity.authenticatedAt < startedAt - 60_000
        : false
    ) {
      await recordAuth(c, deps, {
        name: 'reauth.denied',
        outcome: 'reauth_stale',
        userId: expectedUserId,
        sessionId: session.session.id,
        target: identity.provider,
      });
      return errorPage(c, rt, 403, 'The sign-in was not fresh');
    }
    await storage.setSessionAuthAt(
      session.session.id,
      Math.min(clock.now(), identity.authenticatedAt ?? clock.now()),
      {
        audit: authAudit(c, deps, {
          name: 'reauth.ok',
          userId: expectedUserId,
          sessionId: session.session.id,
          target: identity.provider,
        }),
      },
    );
    return c.redirect(safeNext(next), 303);
  }

  /** Begins a redirect sign-in: the transaction, the binding cookie, and the provider's authorization URL. */
  async function startRedirect(
    c: Ctx,
    provider: Extract<IdentityProvider, { kind: 'redirect' }>,
    options: { next: string; setupCode?: string; reauthUserId?: string },
  ): Promise<Response> {
    const now = clock.now();
    const started = await startLogin(
      { ring: deps.ring, random: deps.random },
      {
        provider: provider.id,
        next: options.next,
        now,
        ...(options.setupCode === undefined ? {} : { setupCode: options.setupCode }),
        ...(options.reauthUserId === undefined ? {} : { reauthUserId: options.reauthUserId }),
      },
    );
    let url: URL;
    try {
      url = await provider.authorizationUrl({
        redirectUri: redirectUri(provider.id),
        state: started.state,
        nonce: started.nonce,
        codeChallenge: started.codeChallenge,
        ...(options.reauthUserId === undefined ? {} : { reauth: true }),
      });
    } catch (error) {
      if (isIdentityError(error)) return denyIdentity(c, error, provider.id);
      throw error;
    }
    await storage.insertLoginTransaction(started.row, now);
    putCookie(c, rt, rt.cookies.login, started.binding, Math.floor(LOGIN_TTL_MS / 1000));
    return c.redirect(url.href, 303);
  }

  // ---- GET /auth/login: the chooser

  app.get('/login', async (c) => {
    const next = safeNext(c.req.query('next'));
    if ((await currentSession(c)).ok) return c.redirect(next, 303);
    const n = c.req.query('notice');
    const notice: Notice | undefined = n === 'signed_out' || n === 'expired' ? n : undefined;
    return signInPage(c, 200, notice, next);
  });

  // ---- GET /auth/login/:provider: starts a redirect sign-in

  app.get('/login/:provider', async (c) => {
    const provider = rt.providers.get(c.req.param('provider'));
    if (provider === undefined) return errorPage(c, rt, 404, 'Not found');
    const next = safeNext(c.req.query('next'));
    if (provider.kind === 'header')
      return c.redirect(`/auth/cf-access?next=${encodeURIComponent(next)}`, 303);
    const refused = await limited(c);
    if (refused !== undefined) return refused;
    return startRedirect(c, provider, { next });
  });

  // ---- GET /auth/callback/:provider

  app.get('/callback/:provider', async (c) => {
    const id = c.req.param('provider');
    const provider = rt.providers.get(id);
    if (provider === undefined || provider.kind !== 'redirect') return errorPage(c, rt, 404, 'Not found');
    // Before any storage write: a flood of bogus callbacks is refused, not recorded (T46).
    const refused = await limited(c);
    if (refused !== undefined) return refused;
    const binding = readCookie(c, rt.cookies.login);
    const q = c.req.query();
    try {
      const finished = await finishLogin(
        { storage, ring: deps.ring },
        { state: q['state'], binding, provider: id, now: clock.now() },
      );
      // Dropped only now: a cross-site navigation to a bogus callback must not end an in-progress sign-in.
      dropCookie(c, rt, rt.cookies.login);
      const tx: LoginTransactionRow = finished.transaction;
      const code = q['code'];
      if (q['error'] !== undefined) throw new IdentityError('idp_error', 'the provider reported an error');
      if (typeof code !== 'string' || code === '' || code.length > MAX_CODE_CHARS) {
        throw new IdentityError('invalid_callback', 'the callback has no code');
      }
      const identity = await provider.complete(
        {
          code,
          redirectUri: redirectUri(id),
          codeVerifier: finished.codeVerifier,
          nonce: finished.nonce,
          ...(q['iss'] === undefined ? {} : { issuer: q['iss'] }),
        },
        { warn: (message, fields) => deps.logger.warn(message, fields) },
      );
      if (tx.setupHash !== null) return await setupWith(c, identity, tx.setupHash, tx.next);
      if (tx.reauthUserId !== null)
        return await reauthWith(c, identity, tx.reauthUserId, tx.createdAt, tx.next);
      return await signInWith(c, identity, tx.next);
    } catch (error) {
      if (isIdentityError(error)) return denyIdentity(c, error, id);
      throw error;
    }
  });

  // ---- GET /auth/cf-access: the proxy already authenticated the person

  app.get('/cf-access', async (c) => {
    const provider = rt.providers.get('cf-access');
    if (provider === undefined || provider.kind !== 'header') return errorPage(c, rt, 404, 'Not found');
    const refused = await limited(c);
    if (refused !== undefined) return refused;
    try {
      return await signInWith(c, await provider.verify(c.req.raw.headers), safeNext(c.req.query('next')));
    } catch (error) {
      if (isIdentityError(error)) return denyIdentity(c, error, 'cf-access');
      throw error;
    }
  });

  // ---- /auth/setup

  const setupPage = (c: Ctx, status: 200 | 400 | 429, error?: 'invalid_code' | 'failed'): Response =>
    htmlPage(
      c,
      rt.pages.setup({
        requestId: c.get('requestId'),
        providers: rt.links.filter((p) => p.kind !== 'token'),
        formToken: formToken(c, rt, deps),
        ...(error === undefined ? {} : { error }),
      }),
      status,
      false,
    );

  app.get('/setup', (c) => setupPage(c, 200));

  app.post('/setup', async (c) => {
    const refused = await limited(c);
    if (refused !== undefined) return refused;
    const check = await checkCsrf(c, readCookie(c, rt.cookies.form), rt.origin);
    if (!check.ok) return denyCsrf(c, check.failure, 'setup');
    const code = cleanSetupCode(check.form['code'] ?? '');
    const provider = rt.providers.get(check.form['provider'] ?? '');
    const usable =
      provider !== undefined && looksLikeSetupCode(code)
        ? await storage.findUsableSetupCode(await hashSetupCode(code), clock.now())
        : undefined;
    if (provider === undefined || usable === undefined) {
      const wait = await throttled(c);
      if (wait > 0) {
        c.header('Retry-After', String(wait));
        return setupPage(c, 429, 'failed');
      }
      await recordAuth(c, deps, { name: 'setup.denied', outcome: 'setup_invalid', target: 'form' });
      return setupPage(c, 400, provider === undefined ? 'failed' : 'invalid_code');
    }
    if (provider.kind === 'header') {
      try {
        const identity = await provider.verify(c.req.raw.headers);
        return await setupWith(c, identity, usable.hash, '/admin');
      } catch (error) {
        if (isIdentityError(error)) return denyIdentity(c, error, provider.id);
        throw error;
      }
    }
    return startRedirect(c, provider, { next: '/admin', setupCode: code });
  });

  // ---- POST /auth/token: opt-in token sign-in

  app.post('/token', async (c) => {
    if (!settings.tokenSignIn) return errorPage(c, rt, 404, 'Not found');
    const refused = await limited(c);
    if (refused !== undefined) return refused;
    const check = await checkCsrf(c, readCookie(c, rt.cookies.form), rt.origin);
    if (!check.ok) return denyCsrf(c, check.failure, 'token');
    const now = clock.now();
    const result = await authenticate(storage, `Bearer ${check.form['token'] ?? ''}`, now, {
      requiredScope: 'admin',
    });
    if (!result.ok) {
      const wait = await throttled(c);
      if (wait > 0) {
        c.header('Retry-After', String(wait));
        return signInPage(c, 429, 'throttled');
      }
      await recordAuth(c, deps, { name: 'login.denied', outcome: 'token_invalid', target: 'token' });
      return signInPage(c, 401, 'failed');
    }
    return startSession(c, result.user, 'token', safeNext(check.form['next']), 'login.ok', {
      tokenId: result.token.id,
    });
  });

  // ---- /auth/reauth

  app.get('/reauth', async (c) => {
    const session = await currentSession(c);
    const next = safeNext(c.req.query('next'));
    if (!session.ok) return c.redirect(`/auth/login?next=${encodeURIComponent(next)}`, 303);
    const link = rt.links.find((l) => l.id === session.session.provider);
    if (link === undefined) return errorPage(c, rt, 403, 'Sign in again');
    return htmlPage(
      c,
      rt.pages.reauth({
        requestId: c.get('requestId'),
        provider: link,
        next,
        formToken: session.session.csrf,
        tokenSignIn: settings.tokenSignIn,
      }),
      200,
      false,
    );
  });

  app.post('/reauth', async (c) => {
    const session = await currentSession(c);
    if (!session.ok) return c.redirect('/auth/login?notice=expired', 303);
    const check = await checkCsrf(c, session.session.csrf, rt.origin);
    if (!check.ok) {
      await recordAuth(c, deps, {
        name: 'csrf.denied',
        outcome: check.failure,
        userId: session.user.id,
        sessionId: session.session.id,
        target: 'reauth',
      });
      return errorPage(c, rt, 403, 'Request refused');
    }
    const next = safeNext(check.form['next']);
    const providerId = session.session.provider;
    const fail = async (reason: string): Promise<Response> => {
      await recordAuth(c, deps, {
        name: 'reauth.denied',
        outcome: reason,
        userId: session.user.id,
        sessionId: session.session.id,
        target: providerId,
      });
      return errorPage(c, rt, 403, 'Confirmation failed');
    };
    if (providerId === 'token') {
      if (!settings.tokenSignIn) return fail('token_signin_off');
      const result = await authenticate(storage, `Bearer ${check.form['token'] ?? ''}`, clock.now(), {
        requiredScope: 'admin',
      });
      if (!result.ok || result.user.id !== session.user.id) {
        const wait = await throttled(c);
        if (wait > 0) c.header('Retry-After', String(wait));
        return wait > 0 ? signInPage(c, 429, 'throttled') : fail('token_invalid');
      }
      await storage.setSessionAuthAt(session.session.id, clock.now(), {
        audit: authAudit(c, deps, {
          name: 'reauth.ok',
          userId: session.user.id,
          sessionId: session.session.id,
          target: 'token',
        }),
      });
      return c.redirect(next, 303);
    }
    const provider = rt.providers.get(providerId);
    if (provider === undefined) return fail('provider_missing');
    if (provider.kind === 'header') {
      try {
        const identity = await provider.verify(c.req.raw.headers);
        // An assertion has to be from this recent window to count as a fresh authentication.
        const fresh =
          identity.authenticatedAt !== undefined &&
          clock.now() - identity.authenticatedAt < RECENT_AUTH_WINDOW_MS;
        if (!fresh) return fail('reauth_stale');
        return await reauthWith(c, identity, session.user.id, clock.now() - RECENT_AUTH_WINDOW_MS, next);
      } catch (error) {
        if (isIdentityError(error)) return fail(error.code);
        throw error;
      }
    }
    const refused = await limited(c);
    if (refused !== undefined) return refused;
    return startRedirect(c, provider, { next, reauthUserId: session.user.id });
  });

  // ---- POST /auth/logout

  app.post('/logout', async (c) => {
    const session = await currentSession(c);
    if (!session.ok) {
      dropCookie(c, rt, rt.cookies.session);
      return c.redirect('/auth/login?notice=signed_out', 303);
    }
    const check = await checkCsrf(c, session.session.csrf, rt.origin);
    if (!check.ok) {
      await recordAuth(c, deps, {
        name: 'csrf.denied',
        outcome: check.failure,
        userId: session.user.id,
        sessionId: session.session.id,
        target: 'logout',
      });
      return errorPage(c, rt, 403, 'Request refused');
    }
    const now = clock.now();
    if (check.form['everywhere'] === '1') {
      await storage.revokeUserSessions(session.user.id, now, {
        audit: authAudit(c, deps, {
          name: 'logout.all',
          userId: session.user.id,
          sessionId: session.session.id,
        }),
      });
    } else {
      await storage.revokeSession(session.session.id, now, {
        audit: authAudit(c, deps, {
          name: 'logout',
          userId: session.user.id,
          sessionId: session.session.id,
          target: session.session.id,
        }),
      });
    }
    dropCookie(c, rt, rt.cookies.session);
    return c.redirect('/auth/login?notice=signed_out', 303);
  });

  app.all('*', (c) => errorPage(c, rt, 404, 'Not found'));
  return app;
}
