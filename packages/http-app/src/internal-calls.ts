// SPDX-License-Identifier: Apache-2.0
// In-process calls from the panel to the admin API (ADR-0017). A call is a `Request` object registered here with the
// principal and request id of the panel request that made it; the admin app trusts only requests found in this map.
// The map is private to the package (not exported from the index), and a request that arrives over HTTP is a different
// object, so no outside caller can be in it. The admin API therefore never reads a session cookie.
import type { Context } from 'hono';
import type { ChangeRuntime } from './approvals.ts';
import type { AppEnv, Principal } from './env.ts';

export interface InternalCall {
  readonly principal: Principal;
  readonly requestId: string;
  readonly clientAddress: string;
  readonly changeRuntime?: ChangeRuntime;
}

export const internalCalls: WeakMap<Request, InternalCall> = new WeakMap();

export interface AdminApiResult {
  readonly status: number;
  /** The parsed JSON answer, or `undefined` for an answer without a body (204). */
  readonly body: unknown;
}

/**
 * Runs an admin API route in process with the principal of the current panel request (a signed-in session), and returns
 * its status and JSON body. There is no HTTP round trip, and authorization, validation, the owner boundary and the audit
 * row are the admin API's own. `path` is relative to `/admin/v1` (`/users`, `/audit?limit=50`). Throws when called
 * outside the panel's session middleware.
 */
export async function callAdminApi(
  c: Context<AppEnv>,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<AdminApiResult> {
  const app = c.get('adminApp');
  const principal = c.get('principal');
  if (app === undefined || principal === undefined || principal.via !== 'session') {
    throw new Error('callAdminApi needs a panel session.');
  }
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new TypeError('callAdminApi takes a path such as /users.');
  }
  const request = new Request(`http://admin.internal${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const changeRuntime = c.get('changeRuntime');
  internalCalls.set(request, {
    ...(changeRuntime === undefined ? {} : { changeRuntime }),
    principal,
    requestId: c.get('requestId'),
    clientAddress: c.get('clientAddress'),
  });
  const res = await app.fetch(request);
  const text = await res.text();
  let parsed: unknown;
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }
  return { status: res.status, body: parsed };
}
