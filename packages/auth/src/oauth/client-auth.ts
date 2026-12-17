// SPDX-License-Identifier: Apache-2.0
// Client authentication at the token and revocation endpoints (RFC 6749 §2.3.1, ADR-0019). A public client sends its
// `client_id`; a confidential DCR client authenticates with HTTP Basic or `client_secret` in the form, never both.
// The secret is compared as a SHA-256 digest in constant time.
import { constantTimeEqual } from '../tokens.ts';
import type { ClientAuthMethod } from './client.ts';
import { hashOAuthSecret } from './tokens.ts';

const MAX_HEADER_LENGTH = 1024;
const MAX_PART_LENGTH = 512;

export interface ClientCredentials {
  readonly clientId: string;
  /** Present for `client_secret_basic` and `client_secret_post`. */
  readonly secret?: string;
  readonly method: ClientAuthMethod;
}

export type ClientCredentialsResult =
  | { readonly ok: true; readonly credentials: ClientCredentials }
  | { readonly ok: false; readonly reason: 'missing' | 'malformed' | 'multiple' };

/** `application/x-www-form-urlencoded` decoding of one Basic credential part (RFC 6749 §2.3.1). */
function formDecode(part: string): string | undefined {
  try {
    return decodeURIComponent(part.replaceAll('+', ' '));
  } catch {
    return undefined;
  }
}

function parseBasic(header: string): { id: string; secret: string } | undefined {
  const m = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header);
  if (m === null) return undefined;
  let decoded: string;
  try {
    decoded = atob(m[1] as string);
  } catch {
    return undefined;
  }
  const colon = decoded.indexOf(':');
  if (colon <= 0) return undefined;
  const id = formDecode(decoded.slice(0, colon));
  const secret = formDecode(decoded.slice(colon + 1));
  if (id === undefined || secret === undefined || id === '' || secret === '') return undefined;
  if (id.length > MAX_PART_LENGTH || secret.length > MAX_PART_LENGTH) return undefined;
  return { id, secret };
}

/**
 * Read the client's credentials from the `Authorization` header and the form. A Basic header and a `client_secret`
 * together, or a Basic header naming another client than the form's `client_id`, are refused (`multiple`).
 */
export function readClientCredentials(
  authorization: string | null | undefined,
  form: URLSearchParams,
): ClientCredentialsResult {
  const formIds = form.getAll('client_id');
  const formSecrets = form.getAll('client_secret');
  if (formIds.length > 1 || formSecrets.length > 1) return { ok: false, reason: 'malformed' };
  const formId = formIds[0];
  const formSecret = formSecrets[0];
  if (authorization !== undefined && authorization !== null && authorization !== '') {
    if (authorization.length > MAX_HEADER_LENGTH) return { ok: false, reason: 'malformed' };
    // A bearer or other scheme is not client authentication.
    if (!/^Basic /i.test(authorization)) return { ok: false, reason: 'malformed' };
    const basic = parseBasic(authorization);
    if (basic === undefined) return { ok: false, reason: 'malformed' };
    if (formSecret !== undefined && formSecret !== '') return { ok: false, reason: 'multiple' };
    if (formId !== undefined && formId !== basic.id) return { ok: false, reason: 'multiple' };
    return {
      ok: true,
      credentials: { clientId: basic.id, secret: basic.secret, method: 'client_secret_basic' },
    };
  }
  if (formId === undefined || formId === '') return { ok: false, reason: 'missing' };
  if (formId.length > MAX_PART_LENGTH) return { ok: false, reason: 'malformed' };
  // An empty `client_secret` (some public clients send one) counts as absent.
  if (formSecret !== undefined && formSecret !== '') {
    if (formSecret.length > MAX_PART_LENGTH) return { ok: false, reason: 'malformed' };
    return { ok: true, credentials: { clientId: formId, secret: formSecret, method: 'client_secret_post' } };
  }
  return { ok: true, credentials: { clientId: formId, method: 'none' } };
}

const DUMMY_HASH = '0'.repeat(64);

/**
 * Whether the credentials authenticate this client. A public client (`none`) must send no secret. A confidential one
 * must send its secret by either secret method; the digest comparison runs even when no secret hash is stored.
 */
export async function authenticateClient(
  client: {
    readonly clientId: string;
    readonly authMethod: ClientAuthMethod;
    readonly secretHash: string | null;
  },
  credentials: ClientCredentials,
): Promise<boolean> {
  if (credentials.clientId !== client.clientId) return false;
  if (client.authMethod === 'none') return credentials.secret === undefined;
  const digest = await hashOAuthSecret(credentials.secret ?? '');
  const equal = constantTimeEqual(digest, client.secretHash ?? DUMMY_HASH);
  return equal && credentials.secret !== undefined && client.secretHash !== null;
}
