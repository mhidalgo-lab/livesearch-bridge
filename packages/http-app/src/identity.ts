// SPDX-License-Identifier: Apache-2.0
// What the sign-in routes and the session middleware share (ADR-0017): the runtime built from the settings, the audit
// rows of `auth` events, cookie and header helpers, and the page response.
import {
  allowListedFetch,
  type CookieNames,
  cookieNames,
  createIdentityProviders,
  type IdentityProvider,
  type IdentitySettings,
  identityHosts,
  newSecret,
} from '@livesearch-bridge/auth';
import { isLoopbackEndpoint, uuidV4 } from '@livesearch-bridge/core';
import type { NewAuditRow } from '@livesearch-bridge/storage';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppDeps } from './deps.ts';
import type { AppEnv } from './env.ts';
import { type AuthPageRenderer, type AuthProviderLink, builtInAuthPages } from './identity-pages.ts';

export interface IdentityRuntime {
  readonly settings: IdentitySettings;
  /** The panel is reached at this origin; the only `Origin` accepted for its writes. */
  readonly origin: string;
  readonly cookies: CookieNames;
  readonly providers: ReadonlyMap<string, IdentityProvider>;
  /** Providers as the pages list them, `token` last when token sign-in is on. */
  readonly links: readonly AuthProviderLink[];
  /** The page renderer: `AppDeps.authPages`, else the panel's once `loadUi` has run, else the built-in pages. */
  readonly pages: AuthPageRenderer;
  /**
   * Loads `@livesearch-bridge/admin-ui` once (its pages and the panel app). The module is imported on the first sign-in
   * or panel request only, never by an MCP request, so MCP calls do not pay for it (and a host that runs sources
   * without a JSX transform never loads it unless sign-in is used). A failed import is retried by the next request;
   * meanwhile the built-in pages answer.
   */
  loadUi(): Promise<AdminUiModule | undefined>;
}

/** The panel module, loaded on first use. */
export type AdminUiModule = typeof import('@livesearch-bridge/admin-ui');

const TOKEN_LINK: AuthProviderLink = { id: 'token', label: 'Admin token', kind: 'token' };

export function identityRuntime(deps: AppDeps, settings: IdentitySettings): IdentityRuntime {
  const base = deps.identityFetch ?? deps.fetch;
  // The identity allow-list is built from the configuration; a loopback http host is possible only with the test
  // endpoint (`LB_TEST_ENDPOINT`), the one switch that already means "this is a test".
  const fetch = allowListedFetch(base, identityHosts(settings), {
    allowLoopback: deps.endpointOverride !== undefined && isLoopbackEndpoint(deps.endpointOverride),
  });
  const providers = createIdentityProviders(settings, { fetch, clock: deps.clock });
  const links: AuthProviderLink[] = providers.map((p) => ({ id: p.id, label: p.label, kind: p.kind }));
  if (settings.tokenSignIn) links.push(TOKEN_LINK);
  let ui: AdminUiModule | undefined;
  let loading: Promise<AdminUiModule | undefined> | undefined;
  return {
    settings,
    origin: settings.publicUrl,
    cookies: cookieNames(settings.publicUrl),
    providers: new Map(providers.map((p) => [p.id, p])),
    links,
    get pages(): AuthPageRenderer {
      return deps.authPages ?? ui?.authPages ?? builtInAuthPages;
    },
    loadUi() {
      if (ui !== undefined) return Promise.resolve(ui);
      loading ??= import('@livesearch-bridge/admin-ui').then(
        (m) => {
          ui = m;
          return m;
        },
        (error: unknown) => {
          loading = undefined;
          deps.logger.error('admin panel module failed to load', {
            error: error instanceof Error ? error.name : typeof error,
          });
          return undefined;
        },
      );
      return loading;
    },
  };
}

/** The paths the session middleware and the CSRF layers cover: the panel, not the API under it. */
export const isPanelPath = (path: string): boolean =>
  (path === '/admin' || path.startsWith('/admin/')) &&
  path !== '/admin/v1' &&
  !path.startsWith('/admin/v1/') &&
  path !== '/admin/assets' &&
  !path.startsWith('/admin/assets/');

export const isAuthPath = (path: string): boolean => path === '/auth' || path.startsWith('/auth/');

/** Paths where the origin of `LB_PUBLIC_URL` is an accepted `Origin` (the panel and sign-in, not the APIs). */
export const acceptsPublicOrigin = (path: string): boolean =>
  isAuthPath(path) ||
  isPanelPath(path) ||
  path === '/admin/assets' ||
  path.startsWith('/admin/assets/') ||
  // The consent form of the OAuth authorization endpoint (ADR-0019) posts from the panel's origin.
  path === '/oauth/authorize';

/** ADR-0017 CSP. Pages that post to a route which redirects to a provider leave out `form-action` (Chromium applies it to the redirect). */
export const pageCsp = (formAction: boolean): string =>
  [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    ...(formAction ? ["form-action 'self'"] : []),
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "require-trusted-types-for 'script'",
  ].join('; ');

/** The headers every page carries (ADR-0017). */
export function pageHeaders(formAction = true): Record<string, string> {
  return {
    'Content-Security-Policy': pageCsp(formAction),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy':
      'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
  };
}

export function htmlPage(
  c: Context<AppEnv>,
  html: string,
  status: 200 | 303 | 400 | 401 | 403 | 404 | 429 | 500 | 502,
  formAction = true,
): Response {
  return c.html(html, status, pageHeaders(formAction));
}

export function errorPage(
  c: Context<AppEnv>,
  rt: IdentityRuntime,
  status: 400 | 401 | 403 | 404 | 405 | 415 | 429 | 500 | 502,
  title: string,
): Response {
  return c.html(
    rt.pages.error({ requestId: c.get('requestId'), status, title }),
    status as 400,
    pageHeaders(),
  );
}

// ---- cookies

const COOKIE_BASE = { path: '/', httpOnly: true, sameSite: 'Lax' as const };

export function putCookie(
  c: Context<AppEnv>,
  rt: IdentityRuntime,
  name: string,
  value: string,
  maxAgeS: number,
): void {
  setCookie(c, name, value, { ...COOKIE_BASE, secure: rt.cookies.secure, maxAge: maxAgeS });
}

export function dropCookie(c: Context<AppEnv>, rt: IdentityRuntime, name: string): void {
  deleteCookie(c, name, { path: '/', secure: rt.cookies.secure });
}

export const readCookie = (c: Context<AppEnv>, name: string): string | undefined => getCookie(c, name);

/** The double-submit token of the pre-session forms: the cookie's value if it has one, else a new one (set on the answer). */
export function formToken(c: Context<AppEnv>, rt: IdentityRuntime, deps: AppDeps): string {
  const existing = readCookie(c, rt.cookies.form);
  if (existing !== undefined && /^[A-Za-z0-9_-]{43}$/.test(existing)) return existing;
  const token = newSecret(deps.random);
  putCookie(c, rt, rt.cookies.form, token, 3600);
  return token;
}

// ---- audit

export interface AuthAuditInput {
  readonly name: string;
  readonly userId?: string | null;
  readonly sessionId?: string | null;
  readonly target?: string | null;
  /** `ok` or our own reason code, never provider text. */
  readonly outcome?: string;
  readonly argNames?: readonly string[];
}

/** An audit row of an `auth` event. */
export function authAudit(c: Context<AppEnv>, deps: Pick<AppDeps, 'clock'>, a: AuthAuditInput): NewAuditRow {
  return {
    at: deps.clock.now(),
    requestId: c.get('requestId'),
    userId: a.userId ?? null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'auth',
    name: a.name,
    target: a.target ?? null,
    argNames: [...(a.argNames ?? [])],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: a.outcome ?? 'ok',
    keyFingerprint: null,
    sessionId: a.sessionId ?? null,
  };
}

/** Writes an `auth` audit row on its own; a failure is logged, never thrown (the answer to the browser does not depend on it). */
export async function recordAuth(
  c: Context<AppEnv>,
  deps: Pick<AppDeps, 'storage' | 'clock' | 'logger'>,
  a: AuthAuditInput,
): Promise<void> {
  try {
    await deps.storage.appendAudit(authAudit(c, deps, a));
  } catch (error) {
    deps.logger.error('auth audit failed', {
      requestId: c.get('requestId'),
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

export const newId = (deps: Pick<AppDeps, 'random'>): string => uuidV4(deps.random);
