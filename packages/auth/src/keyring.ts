// SPDX-License-Identifier: Apache-2.0
// Master keys (ADR-0015). Errors name a position, never key material.
import { fromBase64Url, sha256, toHex } from './encoding.ts';

export const MASTER_KEY_BYTES = 32;
const MAX_KEYS = 16;
const KEY_TEXT_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

export class MasterKeyError extends Error {
  override readonly name = 'MasterKeyError';
}

/**
 * Parses `LB_MASTER_KEY` / `LB_MASTER_KEY_FILE` text: keys separated by commas or newlines, each base64 or
 * base64url (padding optional) of exactly 32 bytes. Duplicates are refused. At least one key is required.
 */
export function parseMasterKeys(text: string): Uint8Array[] {
  const parts = text
    .split(/[,\r\n]/)
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (parts.length === 0) throw new MasterKeyError('No master key is configured.');
  if (parts.length > MAX_KEYS) throw new MasterKeyError(`At most ${MAX_KEYS} master keys may be configured.`);
  const keys: Uint8Array[] = [];
  const seen = new Set<string>();
  parts.forEach((part, i) => {
    const where = `Master key ${i + 1}`;
    if (!KEY_TEXT_RE.test(part) || (/[+/]/.test(part) && /[-_]/.test(part))) {
      throw new MasterKeyError(`${where} is not valid base64 or base64url.`);
    }
    const bytes = fromBase64Url(part.replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_'));
    if (bytes === undefined) throw new MasterKeyError(`${where} is not valid base64 or base64url.`);
    if (bytes.length !== MASTER_KEY_BYTES) {
      throw new MasterKeyError(
        `${where} must be exactly ${MASTER_KEY_BYTES} bytes (generate one with openssl rand -base64 32).`,
      );
    }
    const id = toHex(bytes);
    if (seen.has(id)) throw new MasterKeyError(`Master key ${i + 1} repeats an earlier key.`);
    seen.add(id);
    keys.push(bytes);
  });
  return keys;
}

/** The configured master keys: the first seals, every one opens. Holds non-extractable CryptoKeys only. */
export class KeyRing {
  readonly sealingKid: string;
  readonly #keys: ReadonlyMap<string, CryptoKey>;

  private constructor(sealingKid: string, keys: Map<string, CryptoKey>) {
    this.sealingKid = sealingKid;
    this.#keys = keys;
  }

  static async fromKeys(raw: readonly Uint8Array[]): Promise<KeyRing> {
    if (raw.length === 0) throw new MasterKeyError('No master key is configured.');
    const keys = new Map<string, CryptoKey>();
    let first = '';
    for (const bytes of raw) {
      if (bytes.length !== MASTER_KEY_BYTES) throw new MasterKeyError('A master key must be 32 bytes.');
      const kid = toHex((await sha256(bytes)).slice(0, 4));
      if (keys.has(kid)) throw new MasterKeyError('Two master keys share an identifier.');
      keys.set(
        kid,
        await crypto.subtle.importKey('raw', bytes as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']),
      );
      if (first === '') first = kid;
    }
    return new KeyRing(first, keys);
  }

  static async fromText(text: string): Promise<KeyRing> {
    return KeyRing.fromKeys(parseMasterKeys(text));
  }

  kids(): string[] {
    return [...this.#keys.keys()];
  }

  has(kid: string): boolean {
    return this.#keys.has(kid);
  }

  /** @internal for seal.ts */
  key(kid: string): CryptoKey | undefined {
    return this.#keys.get(kid);
  }
}
