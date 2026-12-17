// SPDX-License-Identifier: Apache-2.0
// RFC 8707 resource indicators (ADR-0019): the resource of a workspace is `{issuer}/mcp/{name}`; a token is bound to
// exactly one of them.
import { isScopeName } from '@livesearch-bridge/core';

/** The canonical resource URI of a workspace (workspace names follow the scope-name rule, as in the admin API). */
export const workspaceResource = (issuer: string, workspace: string): string => `${issuer}/mcp/${workspace}`;

/** The metadata URL a 401 on `/mcp/{workspace}` points to (RFC 9728 §3.1, path-inserted well-known URI). */
export const protectedResourceMetadataUrl = (issuer: string, workspace: string): string =>
  `${issuer}/.well-known/oauth-protected-resource/mcp/${workspace}`;

/** True for a workspace name as the admin API accepts it. */
export const isWorkspaceName = (name: unknown): name is string =>
  typeof name === 'string' && isScopeName(name);

/**
 * The workspace name a `resource` value names on this issuer, else undefined. The value must be exactly
 * `{issuer}/mcp/{name}`, optionally with one trailing slash: no query, fragment, credentials, other host or dot segment.
 */
export function workspaceFromResource(issuer: string, resource: unknown): string | undefined {
  if (typeof resource !== 'string' || resource.length > 512) return undefined;
  const prefix = `${issuer}/mcp/`;
  if (!resource.startsWith(prefix)) return undefined;
  let name = resource.slice(prefix.length);
  if (name.endsWith('/')) name = name.slice(0, -1);
  return isWorkspaceName(name) ? name : undefined;
}
