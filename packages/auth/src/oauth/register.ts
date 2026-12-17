// SPDX-License-Identifier: Apache-2.0
// Dynamic client registration (RFC 7591, ADR-0019), only while the owner's switch is on. The caller caps the body at
// 16 KiB and parses the JSON; this validates it. Unknown fields are ignored, as RFC 7591 §2 asks. Error descriptions are
// our own text and never repeat a submitted value.
import { asRecord } from '../identity/http.ts';
import {
  CLIENT_AUTH_METHODS,
  type ClientAuthMethod,
  type ClientDocumentFields,
  checkGrantTypes,
  checkRedirectUris,
  checkResponseTypes,
  cleanClientName,
  type OAuthGrantType,
} from './client.ts';
import { isOnOrigin } from './redirect.ts';

export interface RegistrationRequest {
  readonly name: string | null;
  readonly redirectUris: readonly string[];
  readonly authMethod: ClientAuthMethod;
  readonly grantTypes: readonly OAuthGrantType[];
}

export type RegistrationErrorCode = 'invalid_redirect_uri' | 'invalid_client_metadata';

export type RegistrationResult =
  | { readonly ok: true; readonly request: RegistrationRequest }
  | { readonly ok: false; readonly error: RegistrationErrorCode; readonly description: string };

const fail = (error: RegistrationErrorCode, description: string): RegistrationResult => ({
  ok: false,
  error,
  description,
});

/** Validate a parsed registration body. */
export function validateRegistration(
  body: unknown,
  options: { readonly issuer?: string } = {},
): RegistrationResult {
  const doc = asRecord(body) as ClientDocumentFields | null;
  if (doc === null) return fail('invalid_client_metadata', 'The registration must be a JSON object.');
  if (doc.redirect_uris === undefined)
    return fail('invalid_redirect_uri', 'redirect_uris is required: 1 to 10 redirect URIs.');
  const redirectUris = checkRedirectUris(doc.redirect_uris);
  if (redirectUris === undefined) {
    return fail(
      'invalid_redirect_uri',
      'redirect_uris must hold 1 to 10 URIs: https, http to a loopback host, or a private-use scheme with a dot; no fragment, at most 512 characters.',
    );
  }
  // A long name is cut, not refused (`cleanClientName`).
  const issuer = options.issuer;
  if (issuer !== undefined && redirectUris.some((u) => isOnOrigin(u, issuer)))
    return fail('invalid_redirect_uri', 'A redirect URI may not point at this server.');
  const name = cleanClientName(doc.client_name);
  if (name === undefined) return fail('invalid_client_metadata', 'client_name must be text.');
  const methodRaw = doc.token_endpoint_auth_method ?? 'none';
  if (!(CLIENT_AUTH_METHODS as readonly unknown[]).includes(methodRaw)) {
    return fail(
      'invalid_client_metadata',
      'token_endpoint_auth_method must be none, client_secret_basic or client_secret_post.',
    );
  }
  const grantTypes = checkGrantTypes(doc.grant_types);
  if (grantTypes === undefined) {
    return fail(
      'invalid_client_metadata',
      'grant_types must include authorization_code and may add refresh_token, nothing else.',
    );
  }
  if (!checkResponseTypes(doc.response_types))
    return fail('invalid_client_metadata', 'response_types may only be code.');
  // Scopes are ignored beyond their type: the server grants `mcp` whatever a client asks for.
  if (doc.scope !== undefined && (typeof doc.scope !== 'string' || doc.scope.length > 1000))
    return fail('invalid_client_metadata', 'scope, when sent, must be a space-separated string.');
  return {
    ok: true,
    request: Object.freeze({ name, redirectUris, authMethod: methodRaw as ClientAuthMethod, grantTypes }),
  };
}

/** The RFC 7591 §3.2.1 answer for a registered client; `clientSecret` only for a confidential client, shown once. */
export function registrationResponse(input: {
  readonly clientId: string;
  readonly issuedAt: number;
  readonly request: RegistrationRequest;
  readonly clientSecret?: string;
}): Record<string, unknown> {
  const { request } = input;
  return {
    client_id: input.clientId,
    client_id_issued_at: Math.floor(input.issuedAt / 1000),
    ...(input.clientSecret === undefined
      ? {}
      : { client_secret: input.clientSecret, client_secret_expires_at: 0 }),
    ...(request.name === null ? {} : { client_name: request.name }),
    redirect_uris: [...request.redirectUris],
    grant_types: [...request.grantTypes],
    response_types: ['code'],
    token_endpoint_auth_method: request.authMethod,
    scope: 'mcp',
  };
}
