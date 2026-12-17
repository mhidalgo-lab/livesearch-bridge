// SPDX-License-Identifier: Apache-2.0
// What the OAuth routes share (ADR-0019): the settings, the CIMD resolver (the only outbound path of OAuth, hard rule 7:
// it reaches only the hosts the operator listed), the cached DCR switch, and how a `client_id` becomes a client.
import {
  type ClientMetadataResolver,
  checkClientIdUrl,
  createClientMetadataResolver,
  isDcrClientId,
  looksLikeCimdClientId,
  type MetadataHostPolicy,
  type OAuthClientMetadata,
  type OAuthSettings,
} from '@livesearch-bridge/auth';
import type { FetchLike } from '@livesearch-bridge/core';
import type { OAuthClientRow } from '@livesearch-bridge/storage';
import type { AppDeps } from '../deps.ts';

/** The setting key of the owner's DCR switch (`on` or anything else). */
export const DCR_SETTING = 'oauth.dcr';
/** How long one process or isolate reuses the DCR switch it read. */
export const DCR_CACHE_MS = 30_000;

export type ClientResolution =
  | { readonly ok: true; readonly client: OAuthClientMetadata }
  | { readonly ok: false; readonly reason: string };

export interface OAuthRuntime {
  readonly settings: OAuthSettings;
  /** The origin of `LB_PUBLIC_URL`. */
  readonly issuer: string;
  /** True when at least one client metadata host is listed (or `*`). */
  readonly cimd: boolean;
  /** The owner's DCR switch, read through storage at most once per `DCR_CACHE_MS`. */
  dcrEnabled(): Promise<boolean>;
  /** Forget the cached switch (after an owner changed it in this process). */
  forgetDcr(): void;
  /** The client behind a `client_id` at the authorization endpoint: a registered client, or a fetched CIMD document. */
  resolveClient(clientId: string): Promise<ClientResolution>;
}

/** The metadata view of a stored client row. */
export function clientFromRow(row: OAuthClientRow): OAuthClientMetadata {
  return {
    clientId: row.id,
    kind: row.kind,
    name: row.name,
    redirectUris: row.redirectUris,
    authMethod: row.authMethod,
    grantTypes: ['authorization_code', 'refresh_token'],
  };
}

/**
 * Only URLs the host policy accepts ever reach the network, whatever the resolver does: a second gate in front of the
 * outbound fetch (which follows no redirect).
 */
function guardedFetch(fetch: FetchLike, hosts: MetadataHostPolicy, allowLoopback: boolean): FetchLike {
  return (url, init) => {
    const checked = checkClientIdUrl(url, hosts, allowLoopback ? { allowLoopback: true } : {});
    if (typeof checked === 'string') return Promise.reject(new Error('client metadata host refused'));
    return fetch(url, init);
  };
}

export function oauthRuntime(deps: AppDeps, settings: OAuthSettings): OAuthRuntime {
  const hosts = settings.metadataHosts;
  const cimd = hosts === 'any' || hosts.length > 0;
  const allowLoopback = settings.allowLoopbackMetadata;
  const resolver: ClientMetadataResolver | undefined = cimd
    ? createClientMetadataResolver({
        fetch: guardedFetch(deps.oauthFetch ?? deps.fetch, hosts, allowLoopback),
        hosts,
        clock: deps.clock,
        ...(allowLoopback ? { allowLoopback: true } : {}),
      })
    : undefined;
  let dcr: { at: number; value: Promise<boolean> } | undefined;
  return {
    settings,
    issuer: settings.issuer,
    cimd,
    dcrEnabled() {
      const now = deps.clock.now();
      if (dcr === undefined || now - dcr.at >= DCR_CACHE_MS || now < dcr.at) {
        const value = deps.storage.getSetting(DCR_SETTING).then(
          (v) => v === 'on',
          () => false,
        );
        dcr = { at: now, value };
      }
      return dcr.value;
    },
    forgetDcr() {
      dcr = undefined;
    },
    async resolveClient(clientId) {
      if (isDcrClientId(clientId)) {
        const row = await deps.storage.getOAuthClient(clientId);
        if (row === undefined || row.kind !== 'dcr') return { ok: false, reason: 'client_unknown' };
        return { ok: true, client: clientFromRow(row) };
      }
      if (resolver !== undefined && looksLikeCimdClientId(clientId)) {
        const result = await resolver.resolve(clientId);
        return result.ok
          ? { ok: true, client: result.client }
          : { ok: false, reason: `cimd_${result.error}` };
      }
      return { ok: false, reason: 'client_unknown' };
    },
  };
}
