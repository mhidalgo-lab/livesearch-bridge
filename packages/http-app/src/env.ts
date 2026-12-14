// SPDX-License-Identifier: Apache-2.0
// The Hono environment shared by every route of the team server (ADR-0015). The request-id and auth middleware set
// these variables; routes only read them.
import type { DeviceTokenRow, UserRow } from '@livesearch-bridge/storage';

/** The authenticated caller of one request: set by the bearer-token middleware, never by a route. */
export interface Principal {
  readonly user: UserRow;
  readonly token: DeviceTokenRow;
}

export interface AppVariables {
  /** UUID v4, also sent back as `X-Request-Id`. */
  readonly requestId: string;
  /** The client address used for throttling (`LB_TRUST_PROXY` decides where it comes from). */
  readonly clientAddress: string;
  /** Set on authenticated routes only. */
  readonly principal: Principal;
}

export interface AppEnv {
  Variables: AppVariables;
}
