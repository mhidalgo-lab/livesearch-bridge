// SPDX-License-Identifier: Apache-2.0
// Sealing of stored secrets (ADR-0015): AES-256-GCM, random 96-bit nonce, AAD binds kind and record id.
import { Secret } from '@livesearch-bridge/core';
import type { NewAuditRow, Storage } from '@livesearch-bridge/storage';
import { fromBase64Url, toBase64Url } from './encoding.ts';
import type { KeyRing } from './keyring.ts';

export type SealErrorCode = 'malformed' | 'unknown-key' | 'auth-failed';

/** Messages are fixed text: never the sealed string, the plaintext or a key. */
export class SealError extends Error {
  override readonly name = 'SealError';
  readonly code: SealErrorCode;
  constructor(code: SealErrorCode) {
    super(
      code === 'malformed'
        ? 'The sealed value is malformed.'
        : code === 'unknown-key'
          ? 'No configured master key can open the sealed value.'
          : 'The sealed value did not authenticate (wrong key, wrong record or altered data).',
    );
    this.code = code;
  }
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SEALED_LENGTH = 16_384;
const KID_RE = /^[0-9a-f]{8}$/;
const KIND_RE = /^[a-z][a-z0-9-]{0,31}$/;

function aad(kind: string, recordId: string): Uint8Array {
  if (!KIND_RE.test(kind) || recordId === '')
    throw new TypeError('A sealed value needs a kind and a record id.');
  return new TextEncoder().encode(`lb:v1:${kind}:${recordId}`);
}

export async function seal(
  ring: KeyRing,
  kind: string,
  recordId: string,
  plaintext: string,
): Promise<string> {
  const key = ring.key(ring.sealingKid);
  if (key === undefined) throw new SealError('unknown-key');
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad(kind, recordId) as BufferSource },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  return `v1.${ring.sealingKid}.${toBase64Url(nonce)}.${toBase64Url(ct)}`;
}

interface Parsed {
  readonly kid: string;
  readonly nonce: Uint8Array;
  readonly ct: Uint8Array;
}

function parse(sealed: string): Parsed {
  if (typeof sealed !== 'string' || sealed.length > MAX_SEALED_LENGTH) throw new SealError('malformed');
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new SealError('malformed');
  const [, kid, n, c] = parts as [string, string, string, string];
  if (!KID_RE.test(kid)) throw new SealError('malformed');
  const nonce = fromBase64Url(n);
  const ct = fromBase64Url(c);
  if (nonce?.length !== NONCE_BYTES || ct === undefined || ct.length < TAG_BYTES)
    throw new SealError('malformed');
  return { kid, nonce, ct };
}

export async function open(ring: KeyRing, kind: string, recordId: string, sealed: string): Promise<Secret> {
  const { kid, nonce, ct } = parse(sealed);
  const key = ring.key(kid);
  if (key === undefined) throw new SealError('unknown-key');
  const additionalData = aad(kind, recordId);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: additionalData as BufferSource },
      key,
      ct as BufferSource,
    );
  } catch {
    throw new SealError('auth-failed');
  }
  try {
    return new Secret(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(plain));
  } catch {
    throw new SealError('auth-failed');
  }
}

/** The key id a sealed value names; throws `malformed`. */
export function sealedKid(sealed: string): string {
  return parse(sealed).kid;
}

/** True when the value is sealed under a key other than the current sealing key. Throws `malformed`. */
export function needsReseal(ring: KeyRing, sealed: string): boolean {
  return sealedKid(sealed) !== ring.sealingKid;
}

export interface RotateOptions {
  /** Rows per page (default 100, 1-1000). */
  readonly batchSize?: number;
  /** The kind rows without one of their own were sealed as (default `storefront-key`); the storage names it per row. */
  readonly kind?: string;
  /** Stop re-sealing after this many rows (scheduled jobs); the rest is left for the next pass. Default: no bound. */
  readonly limit?: number;
  /** Written as the first statement of every batch of re-seals (one row per batch, ADR-0015). */
  readonly audit?: NewAuditRow;
}

export interface RotateResult {
  /** Rows examined this pass: `resealed + skipped + conflicts + failed`. Rows past `limit` are not examined. */
  readonly checked: number;
  /** Rows actually rewritten. */
  readonly resealed: number;
  /** Rows that were already under the current key. */
  readonly skipped: number;
  /** Rows changed by someone else while we worked (compare-and-swap lost): not rewritten by this pass. */
  readonly conflicts: number;
  /** Rows that could not be opened (malformed, unknown key, failed authentication): left untouched. */
  readonly failed: number;
  /**
   * Stored values NOT sealed under the current sealing key after the pass, from a full scan at the end. Zero is the
   * only state in which the old key can be dropped (and then only after running servers restart on the new key).
   */
  readonly remaining: number;
}

/** Re-seals every stored credential under the current sealing key, in batches. Safe to repeat and to interrupt. */
export async function rotate(
  storage: Pick<Storage, 'listSealedPage' | 'resealCredentials'>,
  ring: KeyRing,
  options: RotateOptions = {},
): Promise<RotateResult> {
  const batchSize = Math.min(1000, Math.max(1, Math.trunc(options.batchSize ?? 100)));
  const kind = options.kind ?? 'storefront-key';
  let checked = 0;
  let resealed = 0;
  let conflicts = 0;
  let skipped = 0;
  let failed = 0;
  const limit =
    options.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.trunc(options.limit));
  let attempted = 0;
  let after: string | null = null;
  for (;;) {
    const page = await storage.listSealedPage(after, batchSize);
    const updates: Array<{ id: string; previous: string; sealed: string }> = [];
    for (const row of page) {
      // Rows past the limit are not examined, so they are in no count; `remaining` tells how many are left.
      if (attempted + updates.length >= limit) continue;
      checked++;
      try {
        if (!needsReseal(ring, row.sealed)) {
          skipped++;
          continue;
        }
        const rowKind = row.kind ?? kind;
        const secret = await open(ring, rowKind, row.id, row.sealed);
        updates.push({
          id: row.id,
          previous: row.sealed,
          sealed: await seal(ring, rowKind, row.id, secret.reveal()),
        });
      } catch (error) {
        if (!(error instanceof SealError)) throw error;
        failed++;
      }
    }
    if (updates.length > 0) {
      const written = await storage.resealCredentials(updates, options.audit);
      resealed += written;
      conflicts += updates.length - written;
      attempted += updates.length;
    }
    if (page.length < batchSize || attempted >= limit) break;
    after = (page[page.length - 1] as { id: string }).id;
  }
  // A full check against the CURRENT key only, so the claim "nothing needs the old key" is read, not inferred.
  const remaining = await countNotUnderCurrentKey(storage, ring, batchSize);
  return { checked, resealed, skipped, conflicts, failed, remaining };
}

/** Stored values not sealed under the ring's sealing key (including malformed ones). */
export async function countNotUnderCurrentKey(
  storage: Pick<Storage, 'listSealedPage'>,
  ring: KeyRing,
  batchSize = 500,
): Promise<number> {
  let count = 0;
  let after: string | null = null;
  for (;;) {
    const page = await storage.listSealedPage(after, batchSize);
    for (const row of page) {
      try {
        if (needsReseal(ring, row.sealed)) count++;
      } catch {
        count++;
      }
    }
    if (page.length < batchSize) break;
    after = (page[page.length - 1] as { id: string }).id;
  }
  return count;
}

export interface KeyCheck {
  /** Key ids named by stored values that no configured key has. */
  readonly unknownKids: string[];
  /** Stored values that are not in the sealed format at all. */
  readonly malformed: number;
}

/** Startup check (ADR-0015): which stored values the ring cannot open. */
export async function unknownKids(
  storage: Pick<Storage, 'listSealedPage'>,
  ring: KeyRing,
  batchSize = 500,
): Promise<KeyCheck> {
  const unknown = new Set<string>();
  let malformed = 0;
  let after: string | null = null;
  for (;;) {
    const page = await storage.listSealedPage(after, batchSize);
    for (const row of page) {
      try {
        const kid = sealedKid(row.sealed);
        if (!ring.has(kid)) unknown.add(kid);
      } catch {
        malformed++;
      }
    }
    if (page.length < batchSize) break;
    after = (page[page.length - 1] as { id: string }).id;
  }
  return { unknownKids: [...unknown].sort(), malformed };
}
