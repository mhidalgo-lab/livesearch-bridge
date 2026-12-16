// SPDX-License-Identifier: Apache-2.0
// The `/readyz` key check (ADR-0015): the stored credentials can be opened with the configured master keys, not merely
// named by a key id the ring knows. One sealed value per key id is opened (a wrong key, a rotated-away key or a
// corrupted value all fail authentication); a value that is not in the sealed format counts as not ready.
import { type KeyRing, open, SealError, sealedKid } from '@livesearch-bridge/auth';
import type { Storage } from '@livesearch-bridge/storage';

const PAGE = 500;

export async function storedKeysOpen(
  storage: Pick<Storage, 'listSealedPage'>,
  ring: KeyRing,
): Promise<boolean> {
  const tried = new Set<string>(); // key id and kind: both kinds are opened once per key id
  let after: string | null = null;
  for (;;) {
    const page = await storage.listSealedPage(after, PAGE);
    for (const row of page) {
      let kid: string;
      try {
        kid = sealedKid(row.sealed);
      } catch {
        return false; // malformed row
      }
      if (!ring.has(kid)) return false;
      const kind = row.kind ?? 'storefront-key';
      if (tried.has(`${kid}/${kind}`)) continue;
      tried.add(`${kid}/${kind}`);
      try {
        await open(ring, kind, row.id, row.sealed);
      } catch (error) {
        if (error instanceof SealError) return false;
        throw error;
      }
    }
    if (page.length < PAGE) return true;
    after = (page[page.length - 1] as { id: string }).id;
  }
}
