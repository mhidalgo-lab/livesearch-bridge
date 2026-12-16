// SPDX-License-Identifier: Apache-2.0
// CSRF protection of the panel and the sign-in forms (ADR-0017). Three layers, all required for every unsafe method:
// 1. a synchronizer token in the form field `_csrf`, compared in constant time;
// 2. `Origin` equal to the origin of `LB_PUBLIC_URL`;
// 3. `Sec-Fetch-Site`, when the browser sends it, is `same-origin` (never `cross-site`, and not `same-site` either: a
//    sibling subdomain is not this application).
// `SameSite=Lax` on the cookies is a fourth layer, not a substitute. A request that is not a form post is refused.
import { constantTimeEqual } from '@livesearch-bridge/auth';
import type { Context } from 'hono';
import type { AppEnv } from './env.ts';

export type CsrfFailure = 'content_type' | 'origin' | 'fetch_site' | 'token';

export const CSRF_FIELD = '_csrf';

const FORM_TYPE = /^(application\/x-www-form-urlencoded|multipart\/form-data)\s*(;|$)/i;

export const isUnsafeMethod = (method: string): boolean => !['GET', 'HEAD', 'OPTIONS'].includes(method);

/** The parsed form of a request that passed the three layers, or the layer that refused it. */
export async function checkCsrf(
  c: Context<AppEnv>,
  expectedToken: string | undefined,
  publicOrigin: string,
): Promise<{ ok: true; form: Record<string, string> } | { ok: false; failure: CsrfFailure }> {
  if (c.req.header('origin') !== publicOrigin) return { ok: false, failure: 'origin' };
  const site = c.req.header('sec-fetch-site');
  if (site !== undefined && site !== 'same-origin') return { ok: false, failure: 'fetch_site' };
  if (!FORM_TYPE.test(c.req.header('content-type') ?? '')) return { ok: false, failure: 'content_type' };
  let form: Record<string, string> = {};
  try {
    const body = await c.req.parseBody();
    // Only text fields count; a file part named like a field is ignored.
    form = Object.fromEntries(
      Object.entries(body).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
  } catch {
    return { ok: false, failure: 'token' };
  }
  const given = form[CSRF_FIELD];
  if (expectedToken === undefined || expectedToken === '' || given === undefined) {
    return { ok: false, failure: 'token' };
  }
  return constantTimeEqual(given, expectedToken) ? { ok: true, form } : { ok: false, failure: 'token' };
}
