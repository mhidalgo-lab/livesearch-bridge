// SPDX-License-Identifier: Apache-2.0
// Response headers of every panel page (ADR-0017). The host's edge keeps exactly this policy on HTML pages.

/**
 * Content Security Policy of every HTML page. Stricter than a nonce-based policy: nothing inline exists (no
 * `unsafe-inline`, no nonces), so scripts and styles load only from our own origin, forms post only to our own origin,
 * the page is never framed, there is no `<base>`, and Trusted Types keep scripts away from HTML sinks.
 */
export const UI_CSP: string = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "require-trusted-types-for 'script'",
].join('; ');

/**
 * The policy of sign-in pages whose form posts to a route that answers with a redirect to an identity provider (setup and
 * re-authentication): the same, without `form-action`, because Chromium applies `form-action` to the redirects that
 * follow a form post and `'self'` would stop the sign-in there. Nothing else is looser.
 */
export const UI_CSP_REDIRECT_FORM: string = UI_CSP.replace("form-action 'self'; ", '');

/** Powerful browser features the panel never needs. */
export const PERMISSIONS_POLICY: string = [
  'accelerometer=()',
  'camera=()',
  'geolocation=()',
  'gyroscope=()',
  'magnetometer=()',
  'microphone=()',
  'payment=()',
  'usb=()',
].join(', ');

/**
 * Not `no-referrer`: with it a browser sends `Origin: null` on every form post, which the host's CSRF check rightly
 * refuses. `same-origin` sends the real `Origin` here and no referrer to anyone else.
 */
export const UI_REFERRER_POLICY = 'same-origin';

/** Headers of an HTML page. `no-store`: pages carry CSRF tokens and must never be cached. */
export const UI_PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': UI_REFERRER_POLICY,
  'Content-Security-Policy': UI_CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': PERMISSIONS_POLICY,
});

/** The same, for the pages in {@link UI_CSP_REDIRECT_FORM}'s case. */
export const UI_PAGE_HEADERS_REDIRECT_FORM: Readonly<Record<string, string>> = Object.freeze({
  ...UI_PAGE_HEADERS,
  'Content-Security-Policy': UI_CSP_REDIRECT_FORM,
});

export type AuthPageKind = 'signIn' | 'setup' | 'reauth' | 'error';

/** The headers the host sets on the HTML returned by `authPages.<kind>`. */
export function authPageHeaders(kind: AuthPageKind): Readonly<Record<string, string>> {
  return kind === 'setup' || kind === 'reauth' ? UI_PAGE_HEADERS_REDIRECT_FORM : UI_PAGE_HEADERS;
}
