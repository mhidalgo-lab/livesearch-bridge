// SPDX-License-Identifier: Apache-2.0
// The request side of the panel: page and form guards, the form reader, in-process calls to the admin API, redirects
// with flash messages, the re-authentication hand-off, paging links and the mapping of API errors to form errors. One
// kit per app; nothing about a request outlives it (no module-level request state).
import type { Context } from 'hono';
import type { JSX } from 'hono/jsx/jsx-runtime';
import { CSRF_FIELD, localHref, UI_ROLE_RANK, type UiRole } from './components.tsx';
import {
  clearFlashCookie,
  type FlashCode,
  type FlashMessage,
  flashCookie,
  readFlash,
  secureCookiesFor,
} from './flash.ts';
import { errorPage, htmlResponse } from './pages.tsx';
import type { AdminUiDeps, ApiMethod, ApiResult, PanelContext } from './types.ts';

export const LOGIN_PATH = '/auth/login';
export const REAUTH_PATH = '/auth/reauth';
/** Largest form body the kit reads. */
export const MAX_FORM_BYTES: number = 32 * 1024;
const FORM_TYPE = /^application\/x-www-form-urlencoded\s*(;|$)/i;

export interface PageContext {
  readonly panel: PanelContext;
  /** The flash message to show (cleared from the browser by `html`). */
  readonly flash: FlashMessage | null;
  /** Render a page (and clear a shown flash). */
  html(node: JSX.Element, status?: number): Response;
}

/** A form body that passed the content-type, size and CSRF checks, for this panel context only. */
export interface VerifiedForm {
  readonly panel: PanelContext;
  /** The fields, without `_csrf`. */
  readonly fields: URLSearchParams;
}

export type PageHandler = (c: Context, page: PageContext) => Response | Promise<Response>;
export type FormHandler = (c: Context, form: VerifiedForm) => Response | Promise<Response>;

export interface UiKit {
  readonly deps: AdminUiDeps;
  /** A GET page for `minRole` and above: signed-out requests are redirected to sign-in, lower roles get the 403 page. */
  page(minRole: UiRole, handler: PageHandler): (c: Context) => Promise<Response>;
  /** A POST target for `minRole` and above: content type, size and the `_csrf` field are checked before `handler` runs. */
  form(minRole: UiRole, handler: FormHandler): (c: Context) => Promise<Response>;
  /** Call the admin API as the signed-in person. Anything but GET needs the verified form of this request. */
  api(c: Context, method: ApiMethod, path: string, body?: unknown, form?: VerifiedForm): Promise<ApiResult>;
  /** `303` to a same-origin path, optionally with a flash message on the next page. */
  redirect(path: string, flash?: FlashCode): Response;
  /**
   * The answer to an admin API result that is not a success: `LB_ADMIN_REAUTH_REQUIRED` becomes a 303 to
   * `/auth/reauth?next=<back>`, a lost session (401) the sign-in redirect, anything else a redirect to `back` with a fixed
   * message chosen from the status. Nothing from the response body is shown. Use {@link formErrors} to show field
   * errors instead.
   */
  fail(c: Context, result: ApiResult, back: string): Response;
}

/**
 * An admin API path with every interpolated value percent-encoded as one path segment (ids from a form cannot add
 * segments, a query or a fragment): adminPath`/admin/v1/users/${id}`. Empty, `.` and `..` values throw: URL parsing
 * would turn them into another route.
 */
export function adminPath(strings: TemplateStringsArray, ...values: readonly (string | number)[]): string {
  let out = strings[0] ?? '';
  values.forEach((v, i) => {
    const segment = String(v);
    if (segment === '' || segment === '.' || segment === '..') {
      throw new TypeError('invalid admin API path segment');
    }
    out += encodeURIComponent(segment) + (strings[i + 1] ?? '');
  });
  return out;
}

/** The error code of an admin API error body (`{ error: { code } }`), or null. */
export function errorCodeOf(body: unknown): string | null {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof error?.code === 'string' ? error.code : null;
}

/** The admin API's code for "this needs a sign-in from the last 10 minutes" (403). */
export const REAUTH_REQUIRED_CODE = 'LB_ADMIN_REAUTH_REQUIRED';

/** Whether an API result asks for a fresh authentication: exactly status 403 and {@link REAUTH_REQUIRED_CODE}. */
export const needsReauth = (result: ApiResult): boolean =>
  result.status === 403 && errorCodeOf(result.body) === REAUTH_REQUIRED_CODE;

/** The `/auth/reauth?next=` address that returns to `back` (a same-origin path) after signing in again. */
export const reauthHref = (back: string): string =>
  `${REAUTH_PATH}?next=${encodeURIComponent(localHref(back))}`;

const FLASH_BY_STATUS = (status: number): FlashCode => {
  if (status === 400 || status === 413 || status === 422) return 'invalid';
  if (status === 403) return 'not_allowed';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status === 502 || status === 503 || status === 504) return 'unavailable';
  return 'failed';
};

export interface FormErrorSummary {
  /** One sentence for the top of the form. */
  readonly message: string;
  /** Per-field messages, keyed by the first and the last path segment the API named. */
  readonly fields: Readonly<Record<string, string>>;
}

const MESSAGE_MAX = 300;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this strips
const CONTROL = /[\u0000-\u001f\u007f]/g;

/**
 * Maps an admin API error body (`{ error: { code, message } }`) to form errors, or null when the body is not one. The
 * API's messages are its own text (never a submitted value); they are still length-capped and stripped of control
 * characters here, and rendered escaped like everything else. A validation message of the form
 * `Invalid body: name: Too small; email: Invalid.` is split into per-field messages.
 */
export function formErrors(body: unknown): FormErrorSummary | null {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (error === undefined || error === null || typeof error.message !== 'string') return null;
  const message = error.message.replace(CONTROL, ' ').trim().slice(0, MESSAGE_MAX);
  if (message === '') return null;
  const fields: Record<string, string> = {};
  const rest = message.replace(/^Invalid [^:]{1,40}:\s*/, '').replace(/\s*\(and \d+ more\)\.?$/, '');
  for (const part of rest.split('; ')) {
    const m = /^([A-Za-z0-9_-]{1,24})((?:\.[A-Za-z0-9_-]{1,24}){0,3}):\s*(.{1,200}?)\.?$/.exec(part);
    const first = m?.[1];
    const text = m?.[3];
    if (first === undefined || text === undefined) continue;
    // A nested path (`config.environmentId`) is keyed by its first segment and by its last, so a form field with that name
    // shows the message.
    const last = m?.[2]?.split('.').pop();
    for (const key of [first, last]) {
      if (key !== undefined && key !== '' && key !== 'body' && !Object.hasOwn(fields, key))
        fields[key] = text;
    }
  }
  return { message, fields: Object.freeze(fields) };
}

/** An opaque keyset cursor, or null: only the characters cursors are made of, bounded. Anything else is ignored. */
export function readCursor(c: Context, name = 'cursor'): string | null {
  const raw = c.req.query(name);
  return raw !== undefined && /^[A-Za-z0-9_.~-]{1,512}$/.test(raw) ? raw : null;
}

/**
 * A same-origin link to another page of a list: `path` plus the other query `params` (undefined and empty ones are left
 * out) plus the cursor (query parameter `name`, default `cursor`; give a page's own name when a page shows several
 * lists), everything percent-encoded. A null cursor gives null (no such page).
 */
export function cursorHref(
  path: string,
  cursor: string | null | undefined,
  params: Readonly<Record<string, string | undefined>> = {},
  name = 'cursor',
): string | null {
  if (cursor === null || cursor === undefined || cursor === '') return null;
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') query.set(k, v);
  query.set(name, cursor);
  return `${localHref(path)}?${query}`;
}

/** The two links of a keyset page from the cursors the API returned (`next` and `prev` of the list body). */
export function pagerLinks(
  path: string,
  cursors: { readonly next?: string | null | undefined; readonly prev?: string | null | undefined },
  params: Readonly<Record<string, string | undefined>> = {},
  name = 'cursor',
): { readonly prev: string | null; readonly next: string | null } {
  return {
    prev: cursorHref(path, cursors.prev, params, name),
    next: cursorHref(path, cursors.next, params, name),
  };
}

const tokensEqual = (a: string, b: string): boolean => {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i % Math.max(y.length, 1)] ?? 0);
  return diff === 0;
};

export const requestIdOf = (c: Context, panel?: PanelContext): string | undefined => {
  if (panel !== undefined) return panel.requestId;
  const id = c.get('requestId') as unknown;
  return typeof id === 'string' && id !== '' ? id : undefined;
};

export function createUiKit(deps: AdminUiDeps): UiKit {
  const secure = secureCookiesFor(deps.publicUrl);
  // Forms verified by this kit. A WeakSet, not module state: entries die with their request.
  const verified = new WeakSet<VerifiedForm>();

  const toLogin = (c: Context): Response => {
    const unsafe = c.req.method !== 'GET' && c.req.method !== 'HEAD';
    const target = unsafe ? '/admin' : `${c.req.path}${new URL(c.req.url).search}`;
    return new Response(null, {
      status: 303,
      headers: { Location: `${LOGIN_PATH}?${new URLSearchParams({ next: target })}` },
    });
  };

  // The panel context of a request, with the server's features the navigation needs (a new object per request).
  const withFeatures = (panel: PanelContext | undefined): PanelContext | undefined =>
    panel === undefined ? undefined : Object.freeze({ ...panel, oauth: deps.oauth === true });

  const allowed = (panel: PanelContext, minRole: UiRole): boolean =>
    UI_ROLE_RANK[panel.viewer.role] >= UI_ROLE_RANK[minRole];

  const kit: UiKit = {
    deps,

    page: (minRole, handler) => async (c) => {
      const panel = withFeatures(deps.panel(c));
      if (panel === undefined) return toLogin(c);
      if (!allowed(panel, minRole)) return errorPage(403, panel.requestId, panel);
      const flash = readFlash(c.req.header('cookie'), secure);
      return handler(c, {
        panel,
        flash: flash.message,
        html: (node, status = 200) =>
          htmlResponse(node, status, flash.present ? [['Set-Cookie', clearFlashCookie(secure)]] : []),
      });
    },

    form: (minRole, handler) => async (c) => {
      const panel = withFeatures(deps.panel(c));
      if (panel === undefined) return toLogin(c);
      if (!FORM_TYPE.test(c.req.header('content-type') ?? '')) return errorPage(415, panel.requestId, panel);
      const declared = c.req.header('content-length');
      if (declared !== undefined && (!/^\d{1,15}$/.test(declared) || Number(declared) > MAX_FORM_BYTES)) {
        return errorPage(413, panel.requestId, panel);
      }
      const text = await c.req.text();
      if (text.length > MAX_FORM_BYTES) return errorPage(413, panel.requestId, panel);
      const fields = new URLSearchParams(text);
      const tokens = fields.getAll(CSRF_FIELD);
      const token = tokens[0];
      // The host checks CSRF before routing here; this is the second, independent check.
      if (tokens.length !== 1 || token === undefined || !tokensEqual(token, panel.csrfToken)) {
        return errorPage(403, panel.requestId, panel);
      }
      fields.delete(CSRF_FIELD);
      if (!allowed(panel, minRole)) return errorPage(403, panel.requestId, panel);
      const form: VerifiedForm = Object.freeze({ panel, fields });
      verified.add(form);
      return handler(c, form);
    },

    async api(c, method, path, body, form) {
      if (method !== 'GET' && (form === undefined || !verified.has(form))) {
        throw new TypeError('admin API changes from the panel need the verified form of the same request');
      }
      const segments = path.split(/[?#]/, 1)[0]?.split('/') ?? [];
      if (!path.startsWith('/admin/v1/') || segments.some((s) => s === '.' || s === '..' || /%2e/i.test(s))) {
        throw new TypeError('admin API paths start with /admin/v1/ and have no dot segments');
      }
      return deps.api(c, method, path, body);
    },

    redirect(path, flash) {
      const headers = new Headers({ Location: localHref(path) });
      if (flash !== undefined) headers.append('Set-Cookie', flashCookie(flash, secure));
      return new Response(null, { status: 303, headers });
    },

    fail(c, result, back) {
      if (needsReauth(result))
        return new Response(null, { status: 303, headers: { Location: reauthHref(back) } });
      if (result.status === 401) return toLogin(c);
      return kit.redirect(back, FLASH_BY_STATUS(result.status));
    },
  };
  return kit;
}
