// SPDX-License-Identifier: Apache-2.0
// The session middleware of the panel (`/admin`, ADR-0017): loads the session behind the cookie, checks again that the
// user is enabled, sets the principal and the panel context, and requires the three CSRF layers for every unsafe method.
// The admin API under `/admin/v1` is not covered: it stays cookie-free and bearer-only; the panel reaches it through
// `callAdminApi`.
import { isRecentAuth, loadSession } from '@livesearch-bridge/auth';
import type { MiddlewareHandler } from 'hono';
import type { ChangeRuntime } from './approvals.ts';
import { checkCsrf, isUnsafeMethod } from './csrf.ts';
import type { AppDeps } from './deps.ts';
import type { AppEnv, PanelContext } from './env.ts';
import {
  errorPage,
  type IdentityRuntime,
  isPanelPath,
  pageHeaders,
  readCookie,
  recordAuth,
} from './identity.ts';

export function panelSession(
  deps: AppDeps,
  rt: IdentityRuntime,
  changes: ChangeRuntime,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isPanelPath(c.req.path)) return next();
    await rt.loadUi();
    const now = deps.clock.now();
    const check = await loadSession(
      deps.storage,
      readCookie(c, rt.cookies.session),
      deps.clock,
      rt.settings.sessionTimeouts,
    );
    if (!check.ok) {
      if (c.req.method === 'GET' || c.req.method === 'HEAD') {
        const url = new URL(c.req.url);
        const next = encodeURIComponent(`${url.pathname}${url.search}`);
        // Same-origin by construction: `/auth/login` validates `next` again before it is ever used.
        const notice = check.reason === 'malformed' || check.reason === 'unknown' ? '' : '&notice=expired';
        return c.redirect(`/auth/login?next=${next}${notice}`, 303);
      }
      return errorPage(c, rt, 401, 'Sign in required');
    }
    const { session, user } = check;
    c.set('principal', { user, via: 'session', session });
    const panel: PanelContext = {
      viewer: { id: user.id, name: user.name, email: user.email, role: user.role },
      sessionId: session.id,
      csrfToken: session.csrf,
      authAt: session.authAt,
      recentAuth: isRecentAuth(session, now),
      requestId: c.get('requestId'),
    };
    c.set('panel', panel);
    if (deps.adminRoutes !== undefined) c.set('adminApp', deps.adminRoutes);
    c.set('changeRuntime', changes);

    if (isUnsafeMethod(c.req.method)) {
      const csrf = await checkCsrf(c, session.csrf, rt.origin);
      if (!csrf.ok) {
        await recordAuth(c, deps, {
          name: 'csrf.denied',
          outcome: csrf.failure,
          userId: user.id,
          sessionId: session.id,
          target: 'panel',
        });
        return errorPage(c, rt, 403, 'Request refused');
      }
    }
    await next();
    // Defaults for every panel page (ADR-0017); a page that sets its own header keeps it.
    const headers = pageHeaders(true);
    const apply = (h: Headers): void => {
      for (const [name, value] of Object.entries(headers)) if (!h.has(name)) h.set(name, value);
    };
    try {
      apply(c.res.headers);
    } catch {
      c.res = new Response(c.res.body, c.res);
      apply(c.res.headers);
    }
  };
}
