// SPDX-License-Identifier: Apache-2.0
// Who really issued the credential a person is using (ADR-0021). A device token that somebody else than its user or an
// owner issued never carries `admin` or `writes`, and nothing made with it (a panel session, a new token, a connected
// app) may launder that away.
import type { Storage } from '@livesearch-bridge/storage';
import type { Principal } from './env.ts';

/** The id of the untrusted issuer behind the request's credential; undefined when there is none. */
export async function untrustedIssuer(
  storage: Pick<Storage, 'getToken' | 'getUser'>,
  principal: Principal,
): Promise<string | undefined> {
  if (principal.via === 'token') {
    return principal.issuerTrusted ? undefined : (principal.token.issuedBy ?? undefined);
  }
  if (principal.via !== 'session' || principal.session.tokenId === null) return undefined;
  const token = await storage.getToken(principal.session.tokenId);
  const issuedBy = token?.issuedBy;
  if (token === undefined || issuedBy === undefined || issuedBy === null || issuedBy === token.userId)
    return undefined;
  const issuer = await storage.getUser(issuedBy);
  return issuer?.role === 'owner' && issuer.disabledAt === null ? undefined : issuedBy;
}
