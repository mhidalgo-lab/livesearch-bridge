// SPDX-License-Identifier: Apache-2.0

import type { DeviceTokenRow, Storage, UserRow } from '@livesearch-bridge/storage';
import { describe, expect, it } from 'vitest';
import {
  authenticate,
  constantTimeEqual,
  FailureThrottle,
  generateToken,
  hashToken,
  parseToken,
  TOKEN_TOUCH_INTERVAL_MS,
  tokenExpiry,
} from '../src/index.ts';

const NOW = 1_800_000_000_000;
const user = (over: Partial<UserRow> = {}): UserRow => ({
  id: 'u1',
  email: null,
  name: 'Ana',
  role: 'member',
  disabledAt: null,
  createdAt: 0,
  ...over,
});

async function setup(
  tokenOver: Partial<DeviceTokenRow> = {},
  userOver: Partial<UserRow> = {},
  issuerTrusted = true,
) {
  const gen = await generateToken();
  const row: DeviceTokenRow = {
    id: 't1',
    userId: 'u1',
    name: 'laptop',
    scope: 'mcp',
    prefix: gen.prefix,
    hash: gen.hash,
    createdAt: NOW - 1000,
    expiresAt: NOW + 100_000,
    lastUsedAt: null,
    revokedAt: null,
    ...tokenOver,
  };
  const touches: Array<[string, number, number]> = [];
  const storage: Pick<Storage, 'findTokenByPrefix' | 'touchToken'> = {
    async findTokenByPrefix(prefix) {
      return prefix === row.prefix ? { token: row, user: user(userOver), issuerTrusted } : undefined;
    },
    async touchToken(id, now, interval) {
      touches.push([id, now, interval]);
    },
  };
  return { gen, row, storage, touches };
}

describe('token format', () => {
  it('generates lbt_{8 base32}_{43 base64url} with a matching hash', async () => {
    const { token, prefix, hash } = await generateToken();
    expect(token).toMatch(/^lbt_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$/);
    expect(token.startsWith(`lbt_${prefix}_`)).toBe(true);
    expect(hash).toBe(await hashToken(token));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await generateToken()).token).not.toBe(token);
  });

  it('uses the injected random source', async () => {
    const t = await generateToken((n) => new Uint8Array(n));
    expect(t.prefix).toBe('aaaaaaaa');
    expect(t.token).toBe(`lbt_aaaaaaaa_${'A'.repeat(43)}`);
  });

  it('parses strictly', async () => {
    const { token, prefix } = await generateToken();
    expect(parseToken(token)).toBe(prefix);
    for (const bad of [
      '',
      `${token}x`,
      token.slice(1),
      ` ${token}`,
      token.replace('lbt_', 'LBT_'),
      `${token}\n`,
      'x'.repeat(5000),
      token.replace('_', '-'),
    ]) {
      expect(parseToken(bad)).toBeUndefined();
    }
  });

  it('constantTimeEqual compares whole strings', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
  });

  it('validates the lifetime', () => {
    expect(tokenExpiry(0)).toBe(90 * 86_400_000);
    expect(tokenExpiry(0, 365)).toBe(365 * 86_400_000);
    for (const d of [0, 366, 1.5, Number.NaN, -1]) expect(() => tokenExpiry(0, d)).toThrow(RangeError);
  });
});

describe('authenticate', () => {
  it('reports a token somebody else issued, and never lets one reach an owner', async () => {
    const member = await setup({}, {}, false);
    expect(await authenticate(member.storage, `Bearer ${member.gen.token}`, NOW)).toMatchObject({
      ok: true,
      issuerTrusted: false,
    });
    const owner = await setup({}, { role: 'owner' }, false);
    expect(await authenticate(owner.storage, `Bearer ${owner.gen.token}`, NOW)).toEqual({
      ok: false,
      reason: 'revoked',
    });
  });

  it('accepts a valid token and touches it', async () => {
    const { gen, storage, touches, row } = await setup();
    const r = await authenticate(storage, `Bearer ${gen.token}`, NOW);
    expect(r).toMatchObject({ ok: true, token: { id: row.id }, user: { id: 'u1' } });
    expect(touches).toEqual([['t1', NOW, TOKEN_TOUCH_INTERVAL_MS]]);
    expect(TOKEN_TOUCH_INTERVAL_MS).toBe(60_000);
    expect((await authenticate(storage, `bearer ${gen.token}`, NOW)).ok).toBe(true);
  });

  it('gives each failure its reason and does not touch', async () => {
    const good = await setup();
    const other = await generateToken();
    const sameprefix = `lbt_${good.gen.prefix}_${'A'.repeat(43)}`;
    const cases: Array<[string, string | undefined | null]> = [
      ['missing', undefined],
      ['missing', ''],
      ['malformed', 'Basic abc'],
      ['malformed', `Bearer ${good.gen.token} extra`],
      ['malformed', 'Bearer nope'],
      ['malformed', `Bearer ${'x'.repeat(400)}`],
      ['unknown', `Bearer ${other.token}`],
      ['mismatch', `Bearer ${sameprefix}`],
    ];
    for (const [reason, header] of cases) {
      expect(await authenticate(good.storage, header, NOW)).toEqual({ ok: false, reason });
    }
    const expired = await setup({ expiresAt: NOW });
    expect(await authenticate(expired.storage, `Bearer ${expired.gen.token}`, NOW)).toEqual({
      ok: false,
      reason: 'expired',
    });
    const revoked = await setup({ revokedAt: NOW - 1 });
    expect(await authenticate(revoked.storage, `Bearer ${revoked.gen.token}`, NOW)).toEqual({
      ok: false,
      reason: 'revoked',
    });
    const disabled = await setup({}, { disabledAt: NOW - 1 });
    expect(await authenticate(disabled.storage, `Bearer ${disabled.gen.token}`, NOW)).toEqual({
      ok: false,
      reason: 'user-disabled',
    });
    for (const s of [good, expired, revoked, disabled]) expect(s.touches).toEqual([]);
  });
});

describe('authenticate: token scope', () => {
  const header = (token: string): string => `Bearer ${token}`;

  it('accepts only the required scope, with the same refusal either way', async () => {
    const mcp = await setup({ scope: 'mcp' });
    const admin = await setup({ scope: 'admin' }, { role: 'admin' });
    const a = (s: typeof mcp, scope: 'mcp' | 'admin') =>
      authenticate(s.storage, header(s.gen.token), NOW, { requiredScope: scope });
    expect((await a(mcp, 'mcp')).ok).toBe(true);
    expect(await a(mcp, 'admin')).toEqual({ ok: false, reason: 'scope' });
    expect((await a(admin, 'admin')).ok).toBe(true);
    expect(await a(admin, 'mcp')).toEqual({ ok: false, reason: 'scope' });
    expect(mcp.touches).toHaveLength(1);
    expect(admin.touches).toHaveLength(1);
  });

  it('refuses an admin token whose user is now a member, at use time', async () => {
    const s = await setup({ scope: 'admin' }, { role: 'member' });
    expect(await authenticate(s.storage, header(s.gen.token), NOW, { requiredScope: 'admin' })).toEqual({
      ok: false,
      reason: 'scope',
    });
    expect(s.touches).toHaveLength(0);
  });
});

describe('FailureThrottle', () => {
  it('throttles after the limit within the window and recovers', () => {
    const t = new FailureThrottle({ limit: 3, windowMs: 10_000 });
    for (let i = 0; i < 2; i++) t.record('1.2.3.4', NOW);
    expect(t.isThrottled('1.2.3.4', NOW)).toBe(0);
    t.record('1.2.3.4', NOW + 1000);
    expect(t.isThrottled('1.2.3.4', NOW + 2000)).toBe(8);
    expect(t.isThrottled('5.6.7.8', NOW + 2000)).toBe(0);
    expect(t.isThrottled('1.2.3.4', NOW + 10_000)).toBe(0);
    t.record('1.2.3.4', NOW + 10_000);
    expect(t.isThrottled('1.2.3.4', NOW + 10_001)).toBe(0);
  });

  it('bounds memory and drops the least recently seen', () => {
    const t = new FailureThrottle({ limit: 1, maxKeys: 3 });
    for (const k of ['a', 'b', 'c']) t.record(k, NOW);
    t.record('a', NOW);
    t.record('d', NOW);
    expect(t.size).toBe(3);
    expect(t.isThrottled('b', NOW)).toBe(0);
    expect(t.isThrottled('a', NOW)).toBeGreaterThan(0);
  });

  it('never refuses a valid token: the throttle is consulted only after a failure', async () => {
    const { gen, storage } = await setup();
    const throttle = new FailureThrottle({ limit: 2 });
    const client = '9.9.9.9';
    const handle = async (header: string) => {
      const r = await authenticate(storage, header, NOW);
      if (r.ok) return 200;
      throttle.record(client, NOW);
      return throttle.isThrottled(client, NOW) > 0 ? 429 : 401;
    };
    expect(await handle('Bearer nope')).toBe(401);
    expect(await handle('Bearer nope')).toBe(429);
    expect(await handle('Bearer nope')).toBe(429);
    expect(throttle.isThrottled(client, NOW)).toBeGreaterThan(0);
    expect(await handle(`Bearer ${gen.token}`)).toBe(200);
  });
});
