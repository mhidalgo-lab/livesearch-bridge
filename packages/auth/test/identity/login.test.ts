// SPDX-License-Identifier: Apache-2.0
// Login transactions (ADR-0017): sealed secrets, state, binding cookie, single use, and the `next` path.
import type { LoginTransactionRow } from '@livesearch-bridge/storage';
import { describe, expect, it } from 'vitest';
import {
  finishLogin,
  isIdentityError,
  LOGIN_TTL_MS,
  pkceChallenge,
  safeNext,
  sha256Hex,
  startLogin,
} from '../../src/index.ts';
import { KeyRing } from '../../src/keyring.ts';

const NOW = 1_800_000_000_000;
const random = { bytes: (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n)) };

interface MemoryStorage {
  insertLoginTransaction(row: LoginTransactionRow, now: number): Promise<void>;
  consumeLoginTransaction(stateHash: string, now: number): Promise<LoginTransactionRow | undefined>;
}

/** The two transaction methods over a map, with the semantics of the real ones (delete returns the row once). */
async function setup(): Promise<{ storage: MemoryStorage; ring: KeyRing }> {
  const rows = new Map<string, LoginTransactionRow>();
  const storage: MemoryStorage = {
    async insertLoginTransaction(row, now) {
      for (const [k, v] of rows) if (v.expiresAt <= now) rows.delete(k);
      if (rows.has(row.stateHash)) throw new Error('duplicate');
      rows.set(row.stateHash, row);
    },
    async consumeLoginTransaction(stateHash, now) {
      const row = rows.get(stateHash);
      rows.delete(stateHash);
      return row !== undefined && row.expiresAt > now ? row : undefined;
    },
  };
  const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
  return { storage, ring };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (error) {
    if (isIdentityError(error)) return error.code;
    throw error;
  }
}

describe('startLogin / finishLogin', () => {
  it('stores no recoverable secret: the verifier and nonce are sealed, state and binding are hashed', async () => {
    const { storage, ring } = await setup();
    const started = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    await storage.insertLoginTransaction(started.row, NOW);
    const raw = JSON.stringify(started.row);
    expect(raw).not.toContain(started.state);
    expect(raw).not.toContain(started.binding);
    expect(raw).not.toContain(started.nonce);
    expect(started.row.stateHash).toBe(await sha256Hex(started.state));
    expect(started.row.bindingHash).toBe(await sha256Hex(started.binding));
    expect(started.row.expiresAt).toBe(NOW + LOGIN_TTL_MS);
    const finished = await finishLogin(
      { storage, ring },
      { state: started.state, binding: started.binding, provider: 'google', now: NOW + 1000 },
    );
    expect(finished.nonce).toBe(started.nonce);
    expect(await pkceChallenge(finished.codeVerifier)).toBe(started.codeChallenge);
    expect(finished.transaction.next).toBe('/admin');
  });

  it('is single use: a replayed callback finds nothing', async () => {
    const { storage, ring } = await setup();
    const s = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    await storage.insertLoginTransaction(s.row, NOW);
    const input = { state: s.state, binding: s.binding, provider: 'google', now: NOW + 1 };
    expect(await code(finishLogin({ storage, ring }, input))).toBe('ok');
    expect(await code(finishLogin({ storage, ring }, input))).toBe('unknown_state');
  });

  it('refuses a callback from another browser (no cookie, or another one) and burns the transaction', async () => {
    const { storage, ring } = await setup();
    const s = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    await storage.insertLoginTransaction(s.row, NOW);
    expect(
      await code(
        finishLogin({ storage, ring }, { state: s.state, binding: undefined, provider: 'google', now: NOW }),
      ),
    ).toBe('binding_mismatch');
    expect(
      await code(
        finishLogin({ storage, ring }, { state: s.state, binding: s.binding, provider: 'google', now: NOW }),
      ),
    ).toBe('unknown_state');
    const t = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    await storage.insertLoginTransaction(t.row, NOW);
    expect(
      await code(
        finishLogin({ storage, ring }, { state: t.state, binding: 'other', provider: 'google', now: NOW }),
      ),
    ).toBe('binding_mismatch');
  });

  it('refuses a state of the wrong shape, an unknown or expired one, and another provider (mix-up)', async () => {
    const { storage, ring } = await setup();
    const call = (state: string | undefined, provider = 'google', now = NOW) =>
      code(finishLogin({ storage, ring }, { state, binding: 'b', provider, now }));
    expect(await call(undefined)).toBe('invalid_callback');
    expect(await call('short')).toBe('invalid_callback');
    expect(await call('A'.repeat(43))).toBe('unknown_state');
    const s = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    await storage.insertLoginTransaction(s.row, NOW);
    expect(
      await code(
        finishLogin({ storage, ring }, { state: s.state, binding: s.binding, provider: 'github', now: NOW }),
      ),
    ).toBe('provider_mismatch');
    const e = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    await storage.insertLoginTransaction(e.row, NOW);
    expect(
      await code(
        finishLogin(
          { storage, ring },
          { state: e.state, binding: e.binding, provider: 'google', now: NOW + LOGIN_TTL_MS },
        ),
      ),
    ).toBe('unknown_state');
  });

  it('refuses a transaction whose sealed secrets were moved to another row', async () => {
    const { storage, ring } = await setup();
    const a = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    const b = await startLogin({ ring, random }, { provider: 'google', next: '/admin', now: NOW });
    const swapped: LoginTransactionRow = { ...b.row, sealed: a.row.sealed };
    await storage.insertLoginTransaction(swapped, NOW);
    expect(
      await code(
        finishLogin({ storage, ring }, { state: b.state, binding: b.binding, provider: 'google', now: NOW }),
      ),
    ).toBe('unknown_state');
  });

  it('keeps the hash of a setup code, never the code, and the re-authentication user', async () => {
    const { ring } = await setup();
    const setupCode = `lbs_${'x'.repeat(43)}`;
    const s = await startLogin(
      { ring, random },
      { provider: 'google', next: '/admin', now: NOW, setupCode, reauthUserId: 'u1' },
    );
    expect(s.row.setupHash).toBe(await sha256Hex(setupCode));
    expect(JSON.stringify(s.row)).not.toContain(setupCode);
    expect(s.row.reauthUserId).toBe('u1');
  });
});

describe('safeNext', () => {
  it('keeps same-origin panel paths', () => {
    for (const ok of [
      '/admin',
      '/admin/',
      '/admin/users',
      '/admin/users?cursor=abc&x=1',
      '/admin/audit#top',
    ]) {
      expect(safeNext(ok), ok).toBe(ok);
    }
  });

  it('refuses everything that could leave the site, reach the API or smuggle a header', () => {
    for (const bad of [
      '//evil.example',
      '/\\evil.example',
      '///evil.example',
      'https://evil.example/admin',
      'javascript:alert(1)',
      'admin',
      '/admin/v1/users',
      '/admin/v1',
      '/auth/login',
      '/mcp/default',
      '/other',
      '/admin\r\nSet-Cookie: x=1',
      '/admin\u0000',
      '/adminé',
      `/admin/${'a'.repeat(600)}`,
      '',
      '/\\/evil.example',
      '/admin/\\evil',
    ]) {
      expect(safeNext(bad), JSON.stringify(bad).slice(0, 50)).toBe('/admin');
    }
    expect(safeNext(null)).toBe('/admin');
    expect(safeNext(undefined)).toBe('/admin');
  });

  it('keeps an OAuth authorization request (ADR-0019), up to 2 048 characters', () => {
    const query = `/oauth/authorize?client_id=${encodeURIComponent('https://c.example/m')}&state=${'s'.repeat(600)}`;
    expect(query.length).toBeGreaterThan(512);
    expect(safeNext(query)).toBe(query);
    expect(safeNext('/oauth/authorize')).toBe('/oauth/authorize');
    for (const bad of [
      `/oauth/authorize?${'a'.repeat(2048)}`,
      '/oauth/authorizex?a=1',
      '/oauth/./authorize?a=1',
      '/oauth/authorize/../../admin/v1?a=1',
      '/oauth/token?a=1',
      '/oauth/authorize?a=\u0000',
      '//oauth/authorize?a=1',
      '/oauth/authorize?a=1\r\nX: y',
    ]) {
      expect(safeNext(bad), bad.slice(0, 50)).toBe('/admin');
    }
    // A panel path keeps its 512-character limit.
    expect(safeNext(`/admin/${'a'.repeat(600)}`)).toBe('/admin');
  });
});
