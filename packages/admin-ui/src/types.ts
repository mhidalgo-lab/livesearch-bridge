// SPDX-License-Identifier: Apache-2.0
// What the panel needs from its host (`@livesearch-bridge/http-app`). The types are structural: the host satisfies them
// without importing this package.
import type { Context } from 'hono';

export type PanelRole = 'owner' | 'admin' | 'member';

/** The signed-in person behind a request. */
export interface PanelViewer {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly role: PanelRole;
}

/** The signed-in context of one request (set by the host's session middleware, which has already checked CSRF). */
export interface PanelContext {
  readonly viewer: PanelViewer;
  readonly sessionId: string;
  /** The session's CSRF token: every form carries it as the hidden field `_csrf`. */
  readonly csrfToken: string;
  /** Epoch ms of the last real authentication. */
  readonly authAt: number;
  /** Authenticated in the last 10 minutes (the admin API asks for it before high-impact changes). */
  readonly recentAuth: boolean;
  readonly requestId: string;
  /**
   * OAuth for MCP clients is on (ADR-0019): the navigation shows the OAuth screens. Set by the kit from
   * {@link AdminUiDeps.oauth}; a host need not set it.
   */
  readonly oauth?: boolean;
}

export type ApiMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface ApiResult {
  readonly status: number;
  /** Parsed JSON body (null when there is none). On errors: `{ error: { code, message } }`. */
  readonly body: unknown;
}

export interface AdminUiDeps {
  /** The signed-in context of this request; undefined: the panel answers a redirect to `/auth/login?next=`. */
  panel(c: Context): PanelContext | undefined;
  /** In-process call to the admin REST API (a `/admin/v1/...` path) as the signed-in person. */
  api(c: Context, method: ApiMethod, path: string, body?: unknown): Promise<ApiResult>;
  /** `LB_PUBLIC_URL`: decides the cookie name and `Secure` of the flash cookie. */
  readonly publicUrl: string;
  readonly version: string;
  readonly now: () => number;
  /** OAuth for MCP clients is on (`LB_OAUTH=on`, ADR-0019): the "Connected apps" and "OAuth" entries are shown. */
  readonly oauth?: boolean;
}

/** A sign-in method the host offers. `redirect`: identity provider; `header`: Cloudflare Access; `token`: admin token. */
export interface AuthProviderLink {
  readonly id: string;
  readonly label: string;
  readonly kind: 'redirect' | 'header' | 'token';
}

/** Renders the `/auth/*` pages as complete HTML documents (the host adds {@link authPageHeaders}). */
export interface AuthPageRenderer {
  signIn(p: {
    requestId: string;
    providers: readonly AuthProviderLink[];
    next: string;
    tokenSignIn: boolean;
    formToken: string;
    notice?: 'signed_out' | 'expired' | 'denied' | 'failed' | 'throttled';
  }): string;
  setup(p: {
    requestId: string;
    providers: readonly AuthProviderLink[];
    formToken: string;
    error?: 'invalid_code' | 'failed';
  }): string;
  reauth(p: {
    requestId: string;
    provider: AuthProviderLink;
    next: string;
    formToken: string;
    tokenSignIn: boolean;
  }): string;
  error(p: { requestId: string; status: number; title: string }): string;
  /** The OAuth consent page (ADR-0019); see `ConsentPageInput`. */
  consent?(p: ConsentPageInput): string;
}

/**
 * What the OAuth consent page shows (ADR-0019, P6-04). The same shape as the host's `ConsentPageInput`. The client's
 * name is untrusted text: rendered through JSX escaping only.
 */
export interface ConsentPageInput {
  readonly requestId: string;
  readonly csrfToken: string;
  readonly clientName: string | null;
  /** The host of a CIMD `client_id` URL, or "a registered client". */
  readonly clientOrigin: string;
  readonly clientKind: 'cimd' | 'dcr';
  /** DCR: how long ago it was registered here ("5 minutes ago"); such a client is labelled unverified. */
  readonly registeredAgo?: string;
  readonly redirectHost: string;
  readonly workspace: string;
  readonly tools: readonly string[];
  /** What the app could do about changes to the store: nothing, propose them, or also approve them. */
  readonly writes: 'none' | 'propose' | 'approve';
  readonly replaces: boolean;
  readonly atCap: boolean;
  readonly maxConnections: number;
  readonly connectionsHref: string;
  readonly fields: ReadonlyArray<readonly [string, string]>;
}
