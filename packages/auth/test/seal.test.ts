// SPDX-License-Identifier: Apache-2.0

import type { Storage } from '@livesearch-bridge/storage';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { toBase64Url } from '../src/encoding.ts';
import {
  KeyRing,
  MasterKeyError,
  needsReseal,
  open,
  parseMasterKeys,
  rotate,
  SealError,
  seal,
  unknownKids,
} from '../src/index.ts';

const rawKey = () => crypto.getRandomValues(new Uint8Array(32));
const ringOf = (...keys: Uint8Array[]) => KeyRing.fromKeys(keys);
const SECRET = `k${toBase64Url(crypto.getRandomValues(new Uint8Array(18)))}`;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SealError) return e.code;
    throw e;
  }
  return 'none';
}

describe('parseMasterKeys', () => {
  it('accepts base64, base64url, commas and newlines', () => {
    const a = rawKey();
    const b = rawKey();
    const b64 = btoa(String.fromCharCode(...a));
    const text = `${b64},\n  ${toBase64Url(b)}\r\n`;
    const keys = parseMasterKeys(text);
    expect(keys).toHaveLength(2);
    expect(Array.from(keys[0] as Uint8Array)).toEqual(Array.from(a));
    expect(Array.from(keys[1] as Uint8Array)).toEqual(Array.from(b));
  });

  it('refuses bad input without echoing key material', () => {
    const good = toBase64Url(rawKey());
    const short = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const junk = 'not*base64*at*all-and-secret-looking';
    for (const text of ['', ' , \n', short, junk, `${good},${good}`, `${good},${short}`]) {
      let message = '';
      try {
        parseMasterKeys(text);
      } catch (e) {
        expect(e).toBeInstanceOf(MasterKeyError);
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      for (const piece of [good, short, junk]) expect(message).not.toContain(piece);
    }
  });
});

describe('seal and open', () => {
  it('round trips and returns a Secret', async () => {
    const ring = await ringOf(rawKey());
    const sealed = await seal(ring, 'storefront-key', 'cred1', SECRET);
    expect(sealed).toMatch(/^v1\.[0-9a-f]{8}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain(SECRET);
    const secret = await open(ring, 'storefront-key', 'cred1', sealed);
    expect(secret.reveal()).toBe(SECRET);
    expect(String(secret)).not.toContain(SECRET);
  });

  it('uses a fresh nonce each time', async () => {
    const ring = await ringOf(rawKey());
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++)
      seen.add((await seal(ring, 'storefront-key', 'c', SECRET)).split('.')[2] as string);
    expect(seen.size).toBe(200);
  });

  it('binds the record id and the kind', async () => {
    const ring = await ringOf(rawKey());
    const sealed = await seal(ring, 'storefront-key', 'cred1', SECRET);
    expect(await code(open(ring, 'storefront-key', 'cred2', sealed))).toBe('auth-failed');
    expect(await code(open(ring, 'other-kind', 'cred1', sealed))).toBe('auth-failed');
  });

  it('detects tampering with nonce, ciphertext and kid', async () => {
    const ring = await ringOf(rawKey());
    const [v, kid, nonce, ct] = (await seal(ring, 'storefront-key', 'c', SECRET)).split('.') as [
      string,
      string,
      string,
      string,
    ];
    const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    expect(await code(open(ring, 'storefront-key', 'c', [v, kid, flip(nonce), ct].join('.')))).toBe(
      'auth-failed',
    );
    expect(await code(open(ring, 'storefront-key', 'c', [v, kid, nonce, flip(ct)].join('.')))).toBe(
      'auth-failed',
    );
    expect(await code(open(ring, 'storefront-key', 'c', [v, '00000000', nonce, ct].join('.')))).toBe(
      'unknown-key',
    );
  });

  it('fails with a wrong key and says so without leaking', async () => {
    const sealed = await seal(await ringOf(rawKey()), 'storefront-key', 'c', SECRET);
    const other = await ringOf(rawKey());
    let error: unknown;
    try {
      await open(other, 'storefront-key', 'c', sealed);
    } catch (e) {
      error = e;
    }
    expect((error as SealError).code).toBe('unknown-key');
    expect((error as Error).message).not.toContain(sealed);
    expect((error as Error).message).not.toContain(SECRET);
  });

  it('rejects malformed input and never includes it in the message', async () => {
    const ring = await ringOf(rawKey());
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 200 }), async (text) => {
        try {
          await open(ring, 'storefront-key', 'c', text);
          return false;
        } catch (e) {
          return e instanceof SealError && (text.length < 6 || !e.message.includes(text));
        }
      }),
      { numRuns: 200 },
    );
    for (const bad of [
      '',
      'v1',
      'v2.aaaaaaaa.x.y',
      'v1.zzzzzzzz.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      'v1.00000000.AAAA.AAAA',
      `v1.${'0'.repeat(8)}.${'A'.repeat(16)}.${'A'.repeat(99999)}`,
    ]) {
      expect(await code(open(ring, 'storefront-key', 'c', bad))).toBe('malformed');
    }
  });

  it('round trips arbitrary text (property)', async () => {
    const ring = await ringOf(rawKey());
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: 'binary' }),
        fc.string({ minLength: 1, maxLength: 30 }),
        async (text, id) => {
          const sealed = await seal(ring, 'storefront-key', id, text);
          return (await open(ring, 'storefront-key', id, sealed)).reveal() === text;
        },
      ),
      { numRuns: 50 },
    );
  });
});

class FakeCredentials implements Pick<Storage, 'listSealedPage' | 'resealCredentials'> {
  rows = new Map<string, string>();
  async listSealedPage(afterId: string | null, limit: number) {
    return [...this.rows.keys()]
      .sort()
      .filter((id) => afterId === null || id > afterId)
      .slice(0, limit)
      .map((id) => ({ id, sealed: this.rows.get(id) as string }));
  }
  async resealCredentials(rows: ReadonlyArray<{ id: string; previous: string; sealed: string }>) {
    let n = 0;
    for (const r of rows) {
      if (this.rows.get(r.id) === r.previous) {
        this.rows.set(r.id, r.sealed);
        n++;
      }
    }
    return n;
  }
}

describe('rotation', () => {
  it('re-seals under the new first key, in batches, and old key can then be dropped', async () => {
    const oldKey = rawKey();
    const newKey = rawKey();
    const oldRing = await ringOf(oldKey);
    const both = await ringOf(newKey, oldKey);
    const newOnly = await ringOf(newKey);
    const store = new FakeCredentials();
    for (let i = 0; i < 7; i++)
      store.rows.set(`c${i}`, await seal(oldRing, 'storefront-key', `c${i}`, `${SECRET}${i}`));
    store.rows.set('c9', await seal(both, 'storefront-key', 'c9', 'already-new'));

    expect((await unknownKids(store, newOnly)).unknownKids).toEqual([oldRing.sealingKid]);
    expect((await unknownKids(store, both)).unknownKids).toEqual([]);

    const result = await rotate(store, both, { batchSize: 3 });
    expect(result).toEqual({ checked: 8, resealed: 7, skipped: 1, conflicts: 0, failed: 0, remaining: 0 });
    for (let i = 0; i < 7; i++) {
      const sealed = store.rows.get(`c${i}`) as string;
      expect(needsReseal(both, sealed)).toBe(false);
      expect((await open(newOnly, 'storefront-key', `c${i}`, sealed)).reveal()).toBe(`${SECRET}${i}`);
    }
    expect((await unknownKids(store, newOnly)).unknownKids).toEqual([]);
    expect(await rotate(store, both, { batchSize: 3 })).toEqual({
      checked: 8,
      resealed: 0,
      skipped: 8,
      conflicts: 0,
      failed: 0,
      remaining: 0,
    });
  });

  it('leaves unopenable rows alone and counts them; loses CAS races quietly', async () => {
    const k1 = rawKey();
    const k2 = rawKey();
    const ring = await ringOf(k2, k1);
    const store = new FakeCredentials();
    store.rows.set('a', await seal(await ringOf(k1), 'storefront-key', 'a', 'x'));
    store.rows.set('b', 'garbage');
    store.rows.set('c', await seal(await ringOf(rawKey()), 'storefront-key', 'c', 'x'));
    store.rows.set('d', await seal(await ringOf(k1), 'storefront-key', 'd', 'x'));
    const racing = Object.create(store) as FakeCredentials;
    racing.resealCredentials = async (rows) => {
      store.rows.set('d', 'changed-elsewhere');
      return store.resealCredentials(rows);
    };
    const result = await rotate(racing, ring);
    // The lost race is a conflict, not "already current"; the final scan finds every row still off the new key.
    expect(result).toEqual({ checked: 4, resealed: 1, skipped: 0, conflicts: 1, failed: 2, remaining: 3 });
    expect(store.rows.get('b')).toBe('garbage');
    expect((await unknownKids(store, ring)).malformed).toBe(2);
  });

  it('passes its audit row to every batch of re-seals', async () => {
    const k1 = rawKey();
    const k2 = rawKey();
    const ring = await ringOf(k2, k1);
    const old = await ringOf(k1);
    const store = new FakeCredentials();
    for (let i = 0; i < 5; i++) store.rows.set(`c${i}`, await seal(old, 'storefront-key', `c${i}`, 'x'));
    const seen: unknown[] = [];
    const audited = Object.create(store) as FakeCredentials;
    audited.resealCredentials = async (rows, audit?: unknown) => {
      seen.push(audit);
      return store.resealCredentials(rows);
    };
    const row = { name: 'keys.rotate' } as never;
    await rotate(audited as never, ring, { batchSize: 2, audit: row });
    expect(seen).toEqual([row, row, row]);
  });

  it('stops after `limit` re-seals and finishes on the next pass', async () => {
    const k1 = rawKey();
    const k2 = rawKey();
    const ring = await ringOf(k2, k1);
    const old = await ringOf(k1);
    const store = new FakeCredentials();
    for (let i = 0; i < 7; i++) store.rows.set(`c${i}`, await seal(old, 'storefront-key', `c${i}`, 'x'));
    const first = await rotate(store, ring, { batchSize: 3, limit: 4 });
    expect(first).toMatchObject({ resealed: 4, conflicts: 0, failed: 0, remaining: 3 });
    // Rows past the limit are in no count: the counts add up.
    expect(first.checked).toBe(first.resealed + first.skipped + first.conflicts + first.failed);
    expect(first.checked).toBe(4);
    const second = await rotate(store, ring, { batchSize: 3, limit: 4 });
    expect(second).toMatchObject({ resealed: 3, remaining: 0 });
    expect(await rotate(store, ring, { limit: 4 })).toMatchObject({ resealed: 0, remaining: 0 });
  });
});
