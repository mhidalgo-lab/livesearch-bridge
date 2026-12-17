// SPDX-License-Identifier: Apache-2.0
// The pages of the sign-in routes (`/auth/*`) and the renderer contract the panel package fills in. The built-in
// renderer is deliberately plain: escaped text, no inline script or style (ADR-0017 CSP), forms that post with a CSRF
// field. The panel package supplies a nicer one with the same structure.
import type { ConsentPageInput } from './oauth/pages.ts';

export interface AuthProviderLink {
  /** URL key: `google`, `github`, `oidc`, `cf-access`, or `token`. */
  readonly id: string;
  /** Shown to the person: `Google`, `GitHub`, the OIDC label, `Cloudflare Access`, `Admin token`. */
  readonly label: string;
  /**
   * `redirect`: a link to `/auth/login/{id}` (a GET that starts the sign-in). `header`: a link to `/auth/cf-access`
   * (the proxy already authenticated the person). `token`: a form that posts the field `token` to `/auth/token`.
   */
  readonly kind: 'redirect' | 'header' | 'token';
}

export interface AuthPageRenderer {
  /** The sign-in chooser (`GET /auth/login`). Token sign-in forms carry `formToken` in the field `_csrf`. */
  signIn(p: {
    requestId: string;
    providers: readonly AuthProviderLink[];
    next: string;
    tokenSignIn: boolean;
    formToken: string;
    notice?: 'signed_out' | 'expired' | 'denied' | 'failed' | 'throttled';
  }): string;
  /** The setup form (`GET /auth/setup`): the code and the provider are posted to `/auth/setup` (fields `code`, `provider`, `_csrf`). */
  setup(p: {
    requestId: string;
    providers: readonly AuthProviderLink[];
    formToken: string;
    error?: 'invalid_code' | 'failed';
  }): string;
  /**
   * The re-authentication page (`GET /auth/reauth`): a form that posts `_csrf` (the session's token), `next` and, for
   * the `token` provider, the field `token` to `/auth/reauth`.
   */
  reauth(p: {
    requestId: string;
    provider: AuthProviderLink;
    next: string;
    formToken: string;
    tokenSignIn: boolean;
  }): string;
  /** A generic error page with the request id. */
  error(p: { requestId: string; status: number; title: string }): string;
  /**
   * The OAuth consent page (`GET /oauth/authorize`, ADR-0019): a form that posts the fields, `_csrf` and `decision`
   * (`allow` or `deny`) to `/oauth/authorize`. Optional: the built-in page is used when a renderer has none.
   */
  consent?(p: ConsentPageInput): string;
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for HTML element content and quoted attribute values. */
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);

const NOTICES: Readonly<Record<string, string>> = {
  signed_out: 'You signed out.',
  expired: 'Your session ended. Sign in again.',
  denied: 'You cannot sign in with this account.',
  failed: 'The sign-in did not work. Try again.',
  throttled: 'Too many attempts. Wait a few minutes and try again.',
};

function page(title: string, requestId: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
<p><small>Request ${escapeHtml(requestId)}</small></p>
</main>
</body>
</html>
`;
}

const csrf = (value: string): string => `<input type="hidden" name="_csrf" value="${escapeHtml(value)}">`;

function tokenForm(action: string, formToken: string, extra = ''): string {
  return `<form method="post" action="${action}">
${csrf(formToken)}
${extra}
<p><label>Admin token <input type="password" name="token" autocomplete="off" required></label></p>
<p><button type="submit">Sign in with a token</button></p>
</form>`;
}

/** The renderer used when the host gives none. */
export const builtInAuthPages: AuthPageRenderer = {
  signIn({ requestId, providers, next, formToken, notice }) {
    const links = providers
      .filter((p) => p.kind !== 'token')
      .map((p) => {
        const href =
          p.kind === 'header'
            ? `/auth/cf-access?next=${encodeURIComponent(next)}`
            : `/auth/login/${encodeURIComponent(p.id)}?next=${encodeURIComponent(next)}`;
        return `<li><a href="${escapeHtml(href)}">Sign in with ${escapeHtml(p.label)}</a></li>`;
      });
    const token = providers.some((p) => p.kind === 'token')
      ? tokenForm('/auth/token', formToken, `<input type="hidden" name="next" value="${escapeHtml(next)}">`)
      : '';
    const note = notice === undefined ? '' : `<p role="alert">${escapeHtml(NOTICES[notice] ?? '')}</p>`;
    return page(
      'Sign in',
      requestId,
      `${note}${links.length > 0 ? `<ul>${links.join('')}</ul>` : ''}${token}<p><a href="/auth/setup">First time here? Use a setup code.</a></p>`,
    );
  },
  setup({ requestId, providers, formToken, error }) {
    const usable = providers.filter((p) => p.kind !== 'token');
    const options = usable
      .map(
        (p, i) =>
          `<p><label><input type="radio" name="provider" value="${escapeHtml(p.id)}"${i === 0 ? ' checked' : ''}> ${escapeHtml(p.label)}</label></p>`,
      )
      .join('\n');
    const note =
      error === undefined
        ? ''
        : `<p role="alert">${error === 'invalid_code' ? 'This setup code is not valid, was used or has expired.' : 'The setup did not work. Try again.'}</p>`;
    const form =
      usable.length === 0
        ? '<p>No sign-in provider is configured, so a setup code cannot be used.</p>'
        : `<form method="post" action="/auth/setup">
${csrf(formToken)}
<p><label>Setup code <input type="password" name="code" autocomplete="off" required></label></p>
${options}
<p><button type="submit">Continue</button></p>
</form>`;
    return page('Set up an owner', requestId, `${note}${form}`);
  },
  reauth({ requestId, provider, next, formToken }) {
    const nextField = `<input type="hidden" name="next" value="${escapeHtml(next)}">`;
    const body =
      provider.kind === 'token'
        ? tokenForm('/auth/reauth', formToken, nextField)
        : `<form method="post" action="/auth/reauth">
${csrf(formToken)}
${nextField}
<p><button type="submit">Confirm with ${escapeHtml(provider.label)}</button></p>
</form>`;
    return page('Confirm it is you', requestId, `<p>This action needs a recent sign-in.</p>${body}`);
  },
  error({ requestId, status, title }) {
    return page(`${status} ${title}`, requestId, '<p><a href="/admin">Back to the panel</a></p>');
  },
};
