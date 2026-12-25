// SPDX-License-Identifier: Apache-2.0
// The admin API client (ADR-0020). It shares the storefront client's engine (`runQuery`: budget per attempt, the
// credential's limiter, retries, response cap, redirect policy, response cache) and differs in the credential, the
// endpoint, the headers and how errors read. It accepts admin documents only, on a scope that has an admin
// credential, and the environment id it sends is always the scope's configured one: no tool argument reaches it.
import { AdminTokenCache } from '../admin/signer.ts';
import type { ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { adminEndpointFor, adminOverrideEndpoint } from '../livesearch/endpoints.ts';
import {
  type AdminScope,
  adminCredentialId,
  requireAdminScope,
  type StoreScope,
} from '../livesearch/scope.ts';
import { USER_AGENT } from '../version.ts';
import {
  type ClientOptions,
  type QueryResult,
  runQuery,
  sanitizeMessages,
  stableJson,
  type Transport,
  type UpstreamMessage,
} from './client.ts';
import { type AdminDocument, type DocumentApi, type GraphQLDocument, isDefinedDocument } from './document.ts';

/** A token cache for hosts that do not share one: its entry lives for this call only. */
function callCache(ctx: ToolContext): AdminTokenCache {
  return ctx.services.adminTokens ?? new AdminTokenCache(1);
}

/** The headers of an admin request, exactly (ADR-0020). Tests assert this set; nothing else is ever added. */
export async function adminHeaders(
  ctx: ToolContext,
  scope: AdminScope,
  requestId: string,
  tokens: AdminTokenCache = callCache(ctx),
): Promise<Record<string, string>> {
  const token = await tokens.token(adminCredentialId(scope), scope.admin, ctx.clock);
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
    'X-Request-Id': requestId,
    'x-api-key': scope.admin.apiKey.reveal(),
    'x-gw-signature': token,
    'Magento-Environment-Id': scope.environmentId,
    'Magento-Website-Code': scope.websiteCode,
    'Magento-Store-Code': scope.storeCode,
    'Magento-Store-View-Code': scope.storeViewCode,
  };
}

function otherGateway(scope: AdminScope): string {
  return scope.admin.gateway === 'production' ? 'sandbox' : 'production';
}

function forbidden(scope: AdminScope, status: number): LbError {
  return new LbError(
    ErrorCode.UpstreamForbidden,
    `The Live Search admin API refused this request (HTTP ${status}).`,
    {
      hint: `The gateway does not say why. Possible causes: the API key and the private key are not the same key pair; scope "${scope.name}" calls the ${scope.admin.gateway} gateway but the key pair belongs to the other one (try gateway: ${otherGateway(scope)}); this machine's clock is off by more than a few minutes; or the data space is not in the project of this key pair. Check the admin credential, then run whoami.`,
      details: { scope: scope.name, gateway: scope.admin.gateway, status },
      localDetails: true,
    },
  );
}

/** The error a response without usable data stands for, or undefined when the errors are not about the request. */
function requestError(scope: AdminScope, errors: readonly UpstreamMessage[]): LbError | undefined {
  const details = { errors: errors.slice(0, 5) };
  if (errors.some((e) => /unknown environment/i.test(e.message))) {
    return new LbError(ErrorCode.UpstreamRejected, 'The admin API does not know this environment id.', {
      hint: `Check the environment id of scope "${scope.name}": it must be the SaaS data space id of a space in the project of this admin key pair. Run whoami.`,
      details,
    });
  }
  if (errors.some((e) => /authorization failed/i.test(e.message))) {
    return new LbError(
      ErrorCode.UpstreamRejected,
      'The admin API refused the key pair for this data space on this gateway.',
      {
        hint: `This data space was probably registered under the ${otherGateway(scope)} gateway's key pair. Scope "${scope.name}" uses the ${scope.admin.gateway} gateway: try gateway: ${otherGateway(scope)} (LB_ADMIN_GATEWAY), or use the other key pair.`,
        details,
      },
    );
  }
  const first = errors[0];
  if (first && /validation error|request validation failed/i.test(first.message)) {
    return new LbError(
      ErrorCode.UpstreamRejected,
      'The admin API rejected the request (see the message in details).',
      {
        hint: 'An argument is probably not valid for this data space (for example a date range or a store view). The store scope headers come from the scope configuration: run whoami.',
        details,
      },
    );
  }
  return undefined;
}

/** Shared with the write client (`mutateAdmin`), which adds its own checks. */
export function adminTransport(ctx: ToolContext, scope: AdminScope): Transport {
  const tokens = callCache(ctx);
  return {
    service: 'Live Search admin',
    scopeName: scope.name,
    limiterId: adminCredentialId(scope),
    hints: {
      timeout: 'Try again, or ask for a shorter time window.',
      tooLarge:
        'The admin API returns whole lists, so a lower limit does not help. For merchandising rules, use kind search.',
      redirect: 'Check LB_ADMIN_GATEWAY: the endpoint is chosen from it.',
      status: 'Run whoami to check the scope (environment id, store codes, admin gateway) this server uses.',
    },
    async cacheKey(c, document, variables) {
      return [
        'admin',
        document.name,
        adminCredentialId(scope),
        await scope.admin.apiKey.fingerprint(),
        await scope.admin.privateKey.fingerprint(),
        scope.admin.gateway,
        scope.environmentId,
        scope.websiteCode,
        scope.storeCode,
        scope.storeViewCode,
        c.endpointOverride ?? '',
        stableJson(variables),
      ].join('\u0000');
    },
    url: (c) =>
      c.endpointOverride === undefined
        ? adminEndpointFor(scope.admin.gateway)
        : adminOverrideEndpoint(c.endpointOverride),
    headers: (c, requestId) => adminHeaders(c, scope, requestId, tokens),
    authError: (status) => forbidden(scope, status),
    rejectedError(status, errors) {
      return (
        requestError(scope, errors) ??
        new LbError(
          ErrorCode.UpstreamRejected,
          `The Live Search admin API rejected the request (HTTP ${status}).`,
          {
            hint: 'Check the arguments; run whoami for the scope this server uses.',
            details: { status, errors: errors.slice(0, 5) },
          },
        )
      );
    },
    interpret<T>(body: unknown, attempts: number): QueryResult<T> {
      const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const errors = sanitizeMessages(obj['errors']);
      const data = obj['data'];
      // HTTP 200 does not mean success here: a wrong environment passes the gateway and fails per field, with
      // every root field null. Field errors are always read before the data is trusted.
      const root = data && typeof data === 'object' ? Object.values(data) : [];
      const empty = root.every((v) => v === null || v === undefined);
      if (errors.length > 0 && empty) {
        throw (
          requestError(scope, errors) ??
          new LbError(
            ErrorCode.UpstreamError,
            'The Live Search admin API returned an error (see the message in details).',
            {
              details: { errors: errors.slice(0, 5) },
            },
          )
        );
      }
      if (data === null || data === undefined || typeof data !== 'object') {
        throw new LbError(ErrorCode.UpstreamError, 'The Live Search admin API returned no data.');
      }
      return { data: data as T, warnings: errors, attempts };
    },
  };
}

/**
 * Sends one admin document for one scope. Same budget, limiter, retry, cap and cache rules as the storefront client
 * (ADR-0009); the credential is the scope's admin credential and nothing else.
 */
export async function queryAdmin<TData, TVars extends Record<string, unknown>>(
  ctx: ToolContext,
  scope: StoreScope,
  document: AdminDocument<TData, TVars>,
  variables: TVars,
  options: ClientOptions = {},
): Promise<QueryResult<TData>> {
  const adminScope = requireAdminScope(scope, `Document ${document.name}`);
  const doc = document as GraphQLDocument<TData, TVars, DocumentApi>;
  if (doc.api !== 'admin') {
    throw new LbError(ErrorCode.Internal, `Document ${doc.name} is not an admin document.`, {
      hint: 'Storefront documents are sent with queryLiveSearch only (ADR-0020).',
    });
  }
  // Read-only, checked again where the request is made (ADR-0010, ADR-0020): only a document `defineDocument`
  // made is sent (it refuses mutations and a second operation), and it must still be a query.
  if (!isDefinedDocument(doc) || !/^\s*query\s/.test(doc.query)) {
    throw new LbError(
      ErrorCode.Internal,
      `Document ${doc.name} is not a query; the admin client only reads.`,
    );
  }
  return runQuery(ctx, adminTransport(ctx, adminScope), doc, variables, options);
}
