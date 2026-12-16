// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { generateTransferKey, openTransfer, sealTransfer, TransferError } from '../src/index.ts';

describe('transfer bundle', () => {
  it('round-trips under a fresh key and uses a new nonce every time', async () => {
    const key = generateTransferKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateTransferKey()).not.toBe(key);
    const a = await sealTransfer('{"x":1}', key);
    const b = await sealTransfer('{"x":1}', key);
    expect(a.nonce).not.toBe(b.nonce);
    expect(await openTransfer(a, key)).toBe('{"x":1}');
    expect(await openTransfer(JSON.parse(JSON.stringify(a)), `${key}\n`)).toBe('{"x":1}');
  });

  it('fails with a fixed message for a wrong key, altered data and a bad shape', async () => {
    const key = generateTransferKey();
    const bundle = await sealTransfer('secret-payload-canary', key);
    const code = async (b: unknown, k: string) => {
      try {
        await openTransfer(b, k);
      } catch (error) {
        expect(error).toBeInstanceOf(TransferError);
        expect((error as Error).message).not.toMatch(/canary|[A-Za-z0-9_-]{43}/);
        return (error as TransferError).code;
      }
      return 'opened';
    };
    expect(await code(bundle, generateTransferKey())).toBe('auth-failed');
    expect(await code(bundle, 'short')).toBe('bad-key');
    // Change the first character: it always alters the first byte (a fixed suffix can equal the real one).
    const altered = `${bundle.ciphertext[0] === 'A' ? 'B' : 'A'}${bundle.ciphertext.slice(1)}`;
    expect(await code({ ...bundle, ciphertext: altered }, key)).toBe('auth-failed');
    expect(await code({ ...bundle, version: 2 }, key)).toBe('unsupported');
    expect(await code({ ...bundle, format: 'x' }, key)).toBe('unsupported');
    expect(await code({ ...bundle, nonce: 'AA' }, key)).toBe('malformed');
    expect(await code({ ...bundle, more: 1 }, key)).toBe('malformed');
    expect(await code('text', key)).toBe('malformed');
  });

  it('binds the format and version as associated data', async () => {
    // The same bytes under other associated data do not open: simulate with a bundle sealed by hand.
    const key = generateTransferKey();
    const raw = Uint8Array.from(atob(`${key.replaceAll('-', '+').replaceAll('_', '/')}=`), (c) =>
      c.charCodeAt(0),
    );
    const k = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode('lb:v1:storefront-key:x') },
        k,
        new TextEncoder().encode('x'),
      ),
    );
    const b64 = (u: Uint8Array) =>
      btoa(String.fromCharCode(...u))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '');
    const bundle = {
      format: 'livesearch-bridge-transfer',
      version: 1,
      alg: 'AES-256-GCM',
      nonce: b64(nonce),
      ciphertext: b64(ct),
    };
    await expect(openTransfer(bundle, key)).rejects.toMatchObject({ code: 'auth-failed' });
  });
});
