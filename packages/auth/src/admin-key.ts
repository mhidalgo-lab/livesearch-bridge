// SPDX-License-Identifier: Apache-2.0
// The sealed value of an `admin-key-pair` credential (ADR-0020): the Services Connector API key and the RSA private key
// as one JSON value, sealed with kind `admin-key-pair` and bound to the credential row id, so a value cannot be moved
// to another row or opened as a storefront key.
import { Secret } from '@livesearch-bridge/core';
import type { KeyRing } from './keyring.ts';
import { open, SealError, seal } from './seal.ts';

export const ADMIN_KEY_PAIR_KIND = 'admin-key-pair';

export interface AdminKeyPair {
  readonly apiKey: Secret;
  readonly privateKey: Secret;
}

export async function sealAdminKeyPair(
  ring: KeyRing,
  credentialId: string,
  pair: { readonly apiKey: string; readonly privateKey: string },
): Promise<string> {
  return seal(
    ring,
    ADMIN_KEY_PAIR_KIND,
    credentialId,
    JSON.stringify({ apiKey: pair.apiKey, privateKey: pair.privateKey }),
  );
}

/** Opens both secrets; a value that is not the expected JSON is reported as a malformed sealed value. */
export async function openAdminKeyPair(
  ring: KeyRing,
  credentialId: string,
  sealed: string,
): Promise<AdminKeyPair> {
  const plain = (await open(ring, ADMIN_KEY_PAIR_KIND, credentialId, sealed)).reveal();
  try {
    const parsed = JSON.parse(plain) as { apiKey?: unknown; privateKey?: unknown };
    if (typeof parsed.apiKey === 'string' && typeof parsed.privateKey === 'string') {
      return { apiKey: new Secret(parsed.apiKey), privateKey: new Secret(parsed.privateKey) };
    }
  } catch {
    // fall through
  }
  throw new SealError('malformed');
}
