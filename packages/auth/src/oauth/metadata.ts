// SPDX-License-Identifier: Apache-2.0
// The discovery documents (ADR-0019): RFC 8414 authorization server metadata and RFC 9728 protected resource
// metadata, plus the `WWW-Authenticate` challenge of `/mcp/*`. Built from configuration only.
import { CLIENT_AUTH_METHODS, OAUTH_GRANT_TYPES } from './client.ts';
import { OAUTH_SCOPE } from './constants.ts';
import { protectedResourceMetadataUrl, workspaceResource } from './resource.ts';

/** RFC 8414 metadata. `registration_endpoint` only while DCR is on; CIMD support only with a host list. */
export function authorizationServerMetadata(
  issuer: string,
  options: { readonly dcr: boolean; readonly cimd: boolean },
): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    ...(options.dcr ? { registration_endpoint: `${issuer}/oauth/register` } : {}),
    response_types_supported: ['code'],
    grant_types_supported: [...OAUTH_GRANT_TYPES],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: [...CLIENT_AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...CLIENT_AUTH_METHODS],
    scopes_supported: [OAUTH_SCOPE],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: options.cimd,
  };
}

/** RFC 9728 metadata of one workspace. */
export function protectedResourceMetadata(issuer: string, workspace: string): Record<string, unknown> {
  return {
    resource: workspaceResource(issuer, workspace),
    authorization_servers: [issuer],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ['header'],
  };
}

/**
 * The `WWW-Authenticate` value of a 401 on `/mcp/{workspace}` while OAuth is on. `invalidToken` adds
 * `error="invalid_token"` (a token was presented and refused). The workspace name is a validated slug, so it needs no
 * quoting beyond the URL.
 */
export function bearerChallenge(issuer: string, workspace: string, invalidToken: boolean): string {
  return [
    `Bearer resource_metadata="${protectedResourceMetadataUrl(issuer, workspace)}"`,
    `scope="${OAUTH_SCOPE}"`,
    ...(invalidToken ? ['error="invalid_token"'] : []),
  ].join(', ');
}
