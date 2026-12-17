// SPDX-License-Identifier: Apache-2.0
// The authorization request (ADR-0019, OAuth 2.1 §4.1.1). The client and its redirect URI are checked first: when
// either is wrong the person sees an error page and is never redirected (an attacker must not turn the server into an
// open redirector). Every later error is sent back to the client's redirect URI with `state` and `iss` (RFC 9207).
import type { OAuthClientMetadata } from './client.ts';
import { OAUTH_MAX_URI_LENGTH, OAUTH_SCOPE } from './constants.ts';
import { isCodeChallenge } from './pkce.ts';
import { isOnOrigin, isValidRedirectUri, matchRedirectUri } from './redirect.ts';
import { workspaceFromResource, workspaceResource } from './resource.ts';

/** Reasons the request cannot even be answered with a redirect. */
export type AuthorizationFatalReason =
  | 'client_id_missing'
  | 'client_unknown'
  | 'redirect_uri_missing'
  | 'redirect_uri_mismatch'
  | 'redirect_uri_own_origin';

/** OAuth error codes sent back to the client (RFC 6749 §4.1.2.1, RFC 8707 `invalid_target`). */
export type AuthorizationErrorCode =
  | 'invalid_request'
  | 'unsupported_response_type'
  | 'invalid_scope'
  | 'invalid_target'
  | 'access_denied'
  | 'server_error'
  | 'temporarily_unavailable';

export interface OAuthAuthorizationRequest {
  readonly clientId: string;
  /** The redirect URI the client presented (or its only registered one); the code is bound to this exact string. */
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state?: string;
  /** Canonical resource: `{issuer}/mcp/{workspace}`, without a trailing slash. */
  readonly resource: string;
  readonly workspace: string;
  readonly scope: typeof OAUTH_SCOPE;
}

export type AuthorizationValidation =
  | { readonly kind: 'fatal'; readonly reason: AuthorizationFatalReason }
  | {
      readonly kind: 'redirect-error';
      readonly redirectUri: string;
      readonly error: AuthorizationErrorCode;
      readonly description: string;
      readonly state?: string;
    }
  | { readonly kind: 'ok'; readonly request: OAuthAuthorizationRequest };

/** Parameters the request takes; each may appear once (RFC 6749 §3.1). */
const KNOWN = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'resource',
  'scope',
] as const;

const once = (params: URLSearchParams, name: string): string | undefined | null => {
  const all = params.getAll(name);
  if (all.length > 1) return null;
  return all[0];
};

/**
 * The `client_id` to resolve (CIMD fetch or storage lookup) before `validateAuthorizationRequest`. A missing,
 * repeated or overlong one is fatal.
 */
export function authorizationClientId(params: URLSearchParams): string | AuthorizationValidation {
  const id = once(params, 'client_id');
  if (id === undefined || id === null || id === '' || id.length > OAUTH_MAX_URI_LENGTH)
    return { kind: 'fatal', reason: 'client_id_missing' };
  return id;
}

/**
 * The checks that need no client and no storage, made before a person without a session is sent to sign in (so a
 * malformed request never costs a sign-in): the shape of `client_id`, the syntax of `redirect_uri` when sent,
 * `response_type`, PKCE and `resource`. `looksLikeClientId` decides which `client_id` values this server could resolve.
 * True when the request is worth a sign-in.
 */
export function precheckAuthorizationRequest(
  params: URLSearchParams,
  ctx: { readonly issuer: string; readonly looksLikeClientId: (id: string) => boolean },
): boolean {
  const id = authorizationClientId(params);
  if (typeof id !== 'string' || !ctx.looksLikeClientId(id)) return false;
  for (const name of KNOWN) if (params.getAll(name).length > 1) return false;
  if (!isValidRedirectUri(once(params, 'redirect_uri'))) return false;
  if (once(params, 'response_type') !== 'code') return false;
  if (!isCodeChallenge(once(params, 'code_challenge'))) return false;
  if (once(params, 'code_challenge_method') !== 'S256') return false;
  const resource = once(params, 'resource');
  return typeof resource === 'string' && workspaceFromResource(ctx.issuer, resource) !== undefined;
}

/**
 * Validate an authorization request against the resolved client (`undefined` when it could not be resolved).
 * `issuer` is the origin of `LB_PUBLIC_URL`.
 */
export function validateAuthorizationRequest(
  params: URLSearchParams,
  ctx: { readonly issuer: string; readonly client: OAuthClientMetadata | undefined },
): AuthorizationValidation {
  const clientId = authorizationClientId(params);
  if (typeof clientId !== 'string') return clientId;
  const { client } = ctx;
  if (client === undefined || client.clientId !== clientId)
    return { kind: 'fatal', reason: 'client_unknown' };

  const presented = once(params, 'redirect_uri');
  if (presented === null) return { kind: 'fatal', reason: 'redirect_uri_mismatch' };
  // Always required (ADR-0019 amendment): the token request must repeat it (OAuth 2.1 §4.1.3), so it must be sent here.
  if (presented === undefined || presented === '') return { kind: 'fatal', reason: 'redirect_uri_missing' };
  if (!matchRedirectUri(client.redirectUris, presented))
    return { kind: 'fatal', reason: 'redirect_uri_mismatch' };
  const redirectUri = presented;
  // A code is never sent back to this server itself (it would land in a page of ours, with the code in the URL).
  if (isOnOrigin(redirectUri, ctx.issuer)) return { kind: 'fatal', reason: 'redirect_uri_own_origin' };

  // From here on errors go back to the client. `state` is echoed only when it is acceptable.
  const stateRaw = once(params, 'state');
  const state =
    typeof stateRaw === 'string' && stateRaw !== '' && stateRaw.length <= OAUTH_MAX_URI_LENGTH
      ? stateRaw
      : undefined;
  const error = (code: AuthorizationErrorCode, description: string): AuthorizationValidation => ({
    kind: 'redirect-error',
    redirectUri,
    error: code,
    description,
    ...(state === undefined ? {} : { state }),
  });

  for (const name of KNOWN) {
    if (params.getAll(name).length > 1)
      return error('invalid_request', 'A parameter was sent more than once.');
  }
  if (stateRaw !== undefined && stateRaw !== null && stateRaw.length > OAUTH_MAX_URI_LENGTH)
    return error('invalid_request', 'state is longer than 512 characters.');
  const responseType = once(params, 'response_type');
  if (responseType !== 'code')
    return error(
      'unsupported_response_type',
      'Only the authorization code flow (response_type=code) is supported.',
    );
  const challenge = once(params, 'code_challenge');
  if (!isCodeChallenge(challenge))
    return error('invalid_request', 'PKCE is required: send code_challenge with code_challenge_method=S256.');
  if (once(params, 'code_challenge_method') !== 'S256')
    return error('invalid_request', 'Only the S256 code challenge method is supported.');
  // Scopes this server does not know are ignored (RFC 6749 §3.3 lets a server grant less than asked): the grant is
  // always `mcp`. A malformed value is still an error.
  const scope = once(params, 'scope');
  if (typeof scope === 'string' && (scope.length > 1000 || !/^[\x21\x23-\x5b\x5d-\x7e ]*$/.test(scope)))
    return error('invalid_scope', 'scope is not a valid list of scopes.');
  const resource = once(params, 'resource');
  if (resource === undefined || resource === null || resource === '')
    return error('invalid_target', 'resource is required: the URL of the workspace, as /mcp/{workspace}.');
  const workspace = workspaceFromResource(ctx.issuer, resource);
  if (workspace === undefined)
    return error(
      'invalid_target',
      'resource must be the URL of a workspace on this server: /mcp/{workspace}.',
    );

  return {
    kind: 'ok',
    request: Object.freeze({
      clientId,
      redirectUri,
      codeChallenge: challenge,
      ...(state === undefined ? {} : { state }),
      resource: workspaceResource(ctx.issuer, workspace),
      workspace,
      scope: OAUTH_SCOPE,
    }),
  };
}

function withParams(redirectUri: string, values: Readonly<Record<string, string | undefined>>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(values)) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}

/** The redirect that carries an error back to the client, with `state` and `iss`; the URI's own query is kept. */
export function authorizationErrorRedirect(
  redirectUri: string,
  input: {
    readonly error: AuthorizationErrorCode;
    readonly description?: string;
    readonly state?: string;
    readonly iss: string;
  },
): string {
  return withParams(redirectUri, {
    error: input.error,
    error_description: input.description,
    state: input.state,
    iss: input.iss,
  });
}

/** The redirect that delivers a code, with `state` and `iss`; the URI's own query is kept. */
export function authorizationCodeRedirect(
  redirectUri: string,
  input: { readonly code: string; readonly state?: string; readonly iss: string },
): string {
  return withParams(redirectUri, { code: input.code, state: input.state, iss: input.iss });
}
