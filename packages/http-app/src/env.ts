// SPDX-License-Identifier: Apache-2.0
// The Hono environment shared by every route of the team server (ADR-0015, ADR-0017). The request-id and auth
// middleware set these variables; routes only read them.
import type {
  DeviceTokenRow,
  OAuthConnectionRow,
  Role,
  SessionRow,
  UserRow,
} from '@livesearch-bridge/storage';
import type { Hono } from 'hono';
import type { ChangeRuntime } from './approvals.ts';

/**
 * The authenticated caller of one request: set by the bearer-token middleware (`via: 'token'`, `/mcp/*` and
 * `/admin/v1/*`) or by the session middleware of the panel (`via: 'session'`, `/admin/*`), never by a route. A session
 * never reaches `/mcp/*`. An OAuth access token (`via: 'oauth'`, ADR-0019) is accepted on `/mcp/*` only, for the one
 * workspace of its connection.
 */
export type Principal =
  | {
      readonly user: UserRow;
      readonly via: 'token';
      readonly token: DeviceTokenRow;
      readonly issuerTrusted: boolean;
    }
  | { readonly user: UserRow; readonly via: 'session'; readonly session: SessionRow }
  | { readonly user: UserRow; readonly via: 'oauth'; readonly connection: OAuthConnectionRow };

/** What the panel needs to know about the signed-in person and their session (set by the session middleware). */
export interface PanelContext {
  readonly viewer: {
    readonly id: string;
    readonly name: string;
    readonly email: string | null;
    readonly role: Role;
  };
  readonly sessionId: string;
  /** The synchronizer token every form of the panel carries in the field `_csrf`. */
  readonly csrfToken: string;
  /** When the person last really authenticated (epoch ms). */
  readonly authAt: number;
  /** True while `authAt` is within the recent-authentication window (10 minutes). */
  readonly recentAuth: boolean;
  readonly requestId: string;
}

export interface AppVariables {
  /** UUID v4, also sent back as `X-Request-Id`. */
  readonly requestId: string;
  /** The client address used for throttling (`LB_TRUST_PROXY` decides where it comes from). */
  readonly clientAddress: string;
  /** Set on authenticated routes only. */
  readonly principal: Principal;
  /** Set under `/admin` (the panel) by the session middleware. */
  readonly panel: PanelContext;
  /** The admin API app that `callAdminApi` runs in process (set with `panel`). */
  readonly adminApp: Hono<AppEnv>;
  /** Applies an approved change (ADR-0021): set with the panel session and carried into its in-process calls. */
  readonly changeRuntime: ChangeRuntime;
}

export interface AppEnv {
  Variables: AppVariables;
}
