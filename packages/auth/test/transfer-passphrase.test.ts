// SPDX-License-Identifier: Apache-2.0
// The passphrase form of the transfer envelope (ADR-0026). The KDF is the caller's; here a stand-in that records calls.
import { describe, expect, it } from 'vitest';
import { type DeriveKey, openWithPassphrase, SCRYPT_PARAMS, sealWithPassphrase } from '../src/transfer.ts';

const calls: number[] = [];
const derive =
  (words: string): DeriveKey =>
  async (salt, { n, r, p }) => {
    calls.push(n);
    const data = new TextEncoder().encode(`${words}:${[...salt]}:${n}:${r}:${p}`);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
  };

describe('passphrase bundle', () => {
  it('opens with the same passphrase and uses a fresh salt and nonce each time', async () => {
    const a = await sealWithPassphrase('hello', derive('one two three'));
    const b = await sealWithPassphrase('hello', derive('one two three'));
    expect(a).toMatchObject({ version: 2, kdf: 'scrypt', ...SCRYPT_PARAMS });
    expect(a.salt).not.toBe(b.salt);
    expect(a.nonce).not.toBe(b.nonce);
    expect(await openWithPassphrase(a, derive('one two three'))).toBe('hello');
    await expect(openWithPassphrase(a, derive('other words'))).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('binds every header field to the ciphertext', async () => {
    const a = await sealWithPassphrase('hello', derive('w'));
    const b = await sealWithPassphrase('hello', derive('w'));
    for (const altered of [
      { ...a, n: a.n * 2 },
      { ...a, p: 2 },
      { ...a, salt: b.salt },
      { ...a, nonce: b.nonce },
      { ...a, ciphertext: b.ciphertext },
    ]) {
      await expect(openWithPassphrase(altered, derive('w'))).rejects.toMatchObject({ code: 'auth-failed' });
    }
  });

  it('refuses parameters out of bounds and other shapes before deriving anything', async () => {
    const good = await sealWithPassphrase('hello', derive('w'));
    calls.length = 0;
    for (const hostile of [
      { ...good, n: 2 ** 30 },
      { ...good, n: 2 ** 14 },
      { ...good, n: 100_000 },
      { ...good, r: 1024 },
      { ...good, p: 1000 },
      { ...good, p: 0 },
      { ...good, kdf: 'none' },
      { ...good, version: 3 },
      { ...good, extra: 1 },
      { ...good, salt: 'AA' },
      { ...good, ciphertext: 'A'.repeat(1_000_000) },
      null,
      [],
    ]) {
      await expect(openWithPassphrase(hostile, derive('w'))).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });
});
