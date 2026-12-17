// SPDX-License-Identifier: Apache-2.0
// What the OAuth routes share (ADR-0019): the settings, the CIMD resolver (the only outbound path of OAuth, hard rule 7:
// it reaches only the hosts the operator listed), the cached DCR switch, and how a `client_id` becomes a client.
import {
  type CimdResult,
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
import { dcrEnabled } from '../admin/oauth-settings.ts';
import type { AppDeps } from '../deps.ts';

/**
 * How long one process or isolate reuses the DCR switch it read (`dcrEnabled`, the one reader of the setting). An
 * owner's change reaches every isolate within this time.
 */
export const DCR_CACHE_MS = 30_000;

export type ClientResolution =
  | {
      readonly ok: true;
      readonly client: OAuthClientMetadata;
      /** DCR: when it was registered here (the consent page says how long ago). */
      readonly registeredAt?: number;
      /** DCR: no owner has approved it yet; nobody may consent to it. */
      readonly pending: boolean;
    }
  | { readonly ok: false; readonly reason: string };

/** Client metadata documents fetched at once, per process or isolate, and per person (T51, T55). */
export const CIMD_MAX_IN_FLIGHT = 4;
export const CIMD_MAX_IN_FLIGHT_PER_USER = 1;

export interface OAuthRuntime {
  readonly settings: OAuthSettings;
  /** The origin of `LB_PUBLIC_URL`. */
  readonly issuer: string;
  /** True when at least one client metadata host is listed (or `*`). */
  readonly cimd: boolean;
  /** The owner's DCR switch, read through storage at most once per `DCR_CACHE_MS`. */
  dcrEnabled(): Promise<boolean>;
  /**
   * The client behind a `client_id` at the authorization endpoint: a registered client, or a CIMD document (cached,
   * or fetched for `userId`; at most `CIMD_MAX_IN_FLIGHT` fetches at once, one per person, else reason `busy`).
   */
  resolveClient(clientId: string, userId: string): Promise<ClientResolution>;
}

/** The metadata view of a stored client row. */
export function clientFromRow(row: OAuthClientRow): OAuthClientMetadata {
  return {
    clientId: row.id,
    kind: row.kind,
    name: row.name,
    redirectUris: row.redirectUris,
    authMethod: row.authMethod,
    grantTypes: row.grantTypes,
  };
}

/**
 * Only URLs the host policy accepts ever reach the network, whatever the resolver does: a second gate in front of the
 * outbound fetch (which follows no redirect).
 */
function guardedFetch(
  fetch: FetchLike,
  hosts: MetadataHostPolicy,
  allowLoopback: boolean,
  issuer: string,
): FetchLike {
  return (url, init) => {
    const checked = checkClientIdUrl(url, hosts, {
      ...(allowLoopback ? { allowLoopback: true } : {}),
      issuer,
    });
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
        fetch: guardedFetch(deps.oauthFetch ?? deps.fetch, hosts, allowLoopback, settings.issuer),
        hosts,
        clock: deps.clock,
        issuer: settings.issuer,
        ...(allowLoopback ? { allowLoopback: true } : {}),
        ...(deps.oauthResolveHost === undefined ? {} : { resolveHost: deps.oauthResolveHost }),
      })
    : undefined;
  let inFlight = 0;
  const inFlightUsers = new Set<string>();
  let dcr: { at: number; value: Promise<boolean> } | undefined;
  return {
    settings,
    issuer: settings.issuer,
    cimd,
    dcrEnabled() {
      const now = deps.clock.now();
      if (dcr === undefined || now - dcr.at >= DCR_CACHE_MS || now < dcr.at) {
        const value = dcrEnabled(deps.storage).catch(() => false);
        dcr = { at: now, value };
      }
      return dcr.value;
    },
    async resolveClient(clientId, userId) {
      if (isDcrClientId(clientId)) {
        const row = await deps.storage.getOAuthClient(clientId);
        if (row === undefined || row.kind !== 'dcr') return { ok: false, reason: 'client_unknown' };
        return {
          ok: true,
          client: clientFromRow(row),
          registeredAt: row.createdAt,
          pending: row.approvedAt === null,
        };
      }
      if (resolver !== undefined && looksLikeCimdClientId(clientId)) {
        const done = (r: CimdResult): ClientResolution =>
          r.ok ? { ok: true, client: r.client, pending: false } : { ok: false, reason: `cimd_${r.error}` };
        const hit = resolver.cached(clientId);
        if (hit !== undefined) return done(hit);
        // A fetch costs up to 5 s and 64 KiB: a few at once, one per person (a signed-in member cannot fan out).
        if (inFlight >= CIMD_MAX_IN_FLIGHT || inFlightUsers.has(userId)) return { ok: false, reason: 'busy' };
        inFlight++;
        inFlightUsers.add(userId);
        try {
          return done(await resolver.resolve(clientId));
        } finally {
          inFlight--;
          inFlightUsers.delete(userId);
        }
      }
      return { ok: false, reason: 'client_unknown' };
    },
  };
}
