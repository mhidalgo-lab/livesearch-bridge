// SPDX-License-Identifier: Apache-2.0
// The transfer bundle of `admin export` / import (ADR-0016): a JSON text sealed with AES-256-GCM under a fresh random
// transfer key. The key is not derived from a master key and is shown or written once; the associated data binds the
// format and its version, so a bundle cannot be opened as anything else and a future format cannot be mistaken for it.
import { fromBase64Url, toBase64Url } from './encoding.ts';

export const TRANSFER_FORMAT = 'livesearch-bridge-transfer';
export const TRANSFER_VERSION = 1;
/** Largest bundle text accepted (the HTTP body limit is 1 MiB; the envelope adds base64 overhead). */
export const MAX_TRANSFER_CIPHERTEXT = 900_000;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export type TransferErrorCode = 'malformed' | 'unsupported' | 'bad-key' | 'auth-failed';

/** Messages are fixed text: never the key, the bundle or the plaintext. */
export class TransferError extends Error {
  override readonly name = 'TransferError';
  readonly code: TransferErrorCode;
  constructor(code: TransferErrorCode) {
    super(
      code === 'malformed'
        ? 'The bundle is malformed.'
        : code === 'unsupported'
          ? 'The bundle is not a supported livesearch-bridge transfer bundle.'
          : code === 'bad-key'
            ? 'The transfer key is not valid.'
            : 'The bundle did not open (wrong transfer key or altered data).',
    );
    this.code = code;
  }
}

/** The sealed envelope as it is written to a file and sent as the `import` value. */
export interface TransferBundle {
  readonly format: typeof TRANSFER_FORMAT;
  readonly version: typeof TRANSFER_VERSION;
  readonly alg: 'AES-256-GCM';
  readonly nonce: string;
  readonly ciphertext: string;
}

const aad = (): BufferSource =>
  new TextEncoder().encode(`${TRANSFER_FORMAT}:v${TRANSFER_VERSION}`) as BufferSource;

function parseKey(text: string): Uint8Array {
  const bytes = typeof text === 'string' ? fromBase64Url(text.trim()) : undefined;
  if (bytes?.length !== KEY_BYTES) throw new TransferError('bad-key');
  return bytes;
}

const importKey = (bytes: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', bytes as BufferSource, 'AES-GCM', false, [usage]);

/** A fresh transfer key: 32 random bytes, unpadded base64url (43 characters). */
export function generateTransferKey(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

/** Seals `plaintext` under `transferKey` (from `generateTransferKey`). */
export async function sealTransfer(plaintext: string, transferKey: string): Promise<TransferBundle> {
  const key = await importKey(parseKey(transferKey), 'encrypt');
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad() },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  return {
    format: TRANSFER_FORMAT,
    version: TRANSFER_VERSION,
    alg: 'AES-256-GCM',
    nonce: toBase64Url(nonce),
    ciphertext: toBase64Url(ct),
  };
}

/** Opens a bundle. `bundle` is untrusted: its shape is checked here. */
export async function openTransfer(bundle: unknown, transferKey: string): Promise<string> {
  if (typeof bundle !== 'object' || bundle === null || Array.isArray(bundle)) {
    throw new TransferError('malformed');
  }
  const b = bundle as Record<string, unknown>;
  const keys = Object.keys(b).sort().join(',');
  if (keys !== 'alg,ciphertext,format,nonce,version') throw new TransferError('malformed');
  if (b['format'] !== TRANSFER_FORMAT || b['version'] !== TRANSFER_VERSION || b['alg'] !== 'AES-256-GCM') {
    throw new TransferError('unsupported');
  }
  if (typeof b['nonce'] !== 'string' || typeof b['ciphertext'] !== 'string') {
    throw new TransferError('malformed');
  }
  if (b['ciphertext'].length > MAX_TRANSFER_CIPHERTEXT) throw new TransferError('malformed');
  const nonce = fromBase64Url(b['nonce']);
  const ct = fromBase64Url(b['ciphertext']);
  if (nonce?.length !== NONCE_BYTES || ct === undefined || ct.length < TAG_BYTES) {
    throw new TransferError('malformed');
  }
  const key = await importKey(parseKey(transferKey), 'decrypt');
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad() },
      key,
      ct as BufferSource,
    );
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(plain);
  } catch {
    throw new TransferError('auth-failed');
  }
}
