// SPDX-License-Identifier: Apache-2.0
// Session helpers (ADR-0017): cookie names, timeouts, the session row, expiry decisions and the recent-auth window.
import type { SessionRow, Storage, UserRow } from '@livesearch-bridge/storage';
import { describe, expect, it } from 'vitest';
import {
  checkSessionTimeouts,
  cookieNames,
  DEFAULT_SESSION_TIMEOUTS,
  hashSecret,
  hashSetupCode,
  isRecentAuth,
  issueSetupCode,
  loadSession,
  looksLikeSetupCode,
  MAX_SESSIONS_PER_USER,
  newSession,
  RECENT_AUTH_WINDOW_MS,
  SESSION_TOUCH_INTERVAL_MS,
} from '../../src/index.ts';

const NOW = 1_800_000_000_000;
const random = { bytes: (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n)) };
const user: UserRow = {
  id: 'u1',
  email: 'a@example.test',
  name: 'A',
  role: 'owner',
  disabledAt: null,
  createdAt: 0,
};

async function fixture(over: Partial<SessionRow> = {}, u: UserRow = user) {
  const made = await newSession(
    { random },
    { userId: u.id, provider: 'google', now: NOW },
    DEFAULT_SESSION_TIMEOUTS,
    's1',
  );
  const row = { ...made.row, ...over };
  const touched: Array<[string, number]> = [];
  const storage: Pick<Storage, 'findSessionByHash' | 'touchSession'> = {
    async findSessionByHash(hash) {
      return hash === row.hash ? { session: row, user: u } : undefined;
    },
    async touchSession(id, now) {
      touched.push([id, now]);
    },
  };
  return { made, row, storage, touched };
}

describe('cookieNames', () => {
  it('uses __Host- names on https and plain ones on loopback http', () => {
    expect(cookieNames('https://bridge.example.test')).toMatchObject({
      session: '__Host-lb_session',
      login: '__Host-lb_login',
      secure: true,
    });
    expect(cookieNames('http://localhost:8787')).toMatchObject({ session: 'lb_session', secure: false });
  });
});

describe('timeouts', () => {
  it('default to 30 minutes idle and 12 hours, and are range checked', () => {
    expect(DEFAULT_SESSION_TIMEOUTS).toEqual({ idleMs: 1_800_000, absoluteMs: 43_200_000 });
    expect(() => checkSessionTimeouts({ idleMs: 60_000, absoluteMs: 7_200_000 })).toThrow(RangeError);
    expect(() => checkSessionTimeouts({ idleMs: 600_000, absoluteMs: 60_000 })).toThrow(RangeError);
    expect(() => checkSessionTimeouts({ idleMs: 7_200_000, absoluteMs: 3_600_000 })).toThrow(RangeError);
    expect(MAX_SESSIONS_PER_USER).toBe(5);
    expect(RECENT_AUTH_WINDOW_MS).toBe(600_000);
  });
});

describe('newSession', () => {
  it('stores only the hash of the cookie secret, with a separate CSRF secret', async () => {
    const { made } = await fixture();
    expect(made.row.hash).toBe(await hashSecret(made.secret));
    expect(JSON.stringify(made.row)).not.toContain(made.secret);
    expect(made.row.csrf).not.toBe(made.secret);
    expect(made.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.row).toMatchObject({
      authAt: NOW,
      lastSeenAt: NOW,
      expiresAt: NOW + 43_200_000,
      revokedAt: null,
    });
  });
});

describe('loadSession', () => {
  const clock = (t: number) => ({ now: () => t });

  it('accepts a live session and touches it', async () => {
    const f = await fixture();
    const r = await loadSession(f.storage, f.made.secret, clock(NOW + 5000), DEFAULT_SESSION_TIMEOUTS);
    expect(r).toMatchObject({ ok: true });
    expect(f.touched).toEqual([['s1', NOW + 5000]]);
    expect(SESSION_TOUCH_INTERVAL_MS).toBe(60_000);
  });

  it('refuses a malformed, missing or unknown cookie without a storage read', async () => {
    const f = await fixture();
    for (const bad of [undefined, '', 'short', `${f.made.secret}x`, 'A'.repeat(43)]) {
      const r = await loadSession(f.storage, bad, clock(NOW), DEFAULT_SESSION_TIMEOUTS);
      expect(r.ok).toBe(false);
    }
  });

  it('ends a session after the idle timeout and after the absolute lifetime, activity or not', async () => {
    const f = await fixture();
    expect(
      await loadSession(f.storage, f.made.secret, clock(NOW + 30 * 60_000), DEFAULT_SESSION_TIMEOUTS),
    ).toEqual({
      ok: false,
      reason: 'idle',
    });
    const busy = await fixture({ lastSeenAt: NOW + 12 * 3_600_000 - 1000 });
    expect(
      await loadSession(
        busy.storage,
        busy.made.secret,
        clock(NOW + 12 * 3_600_000),
        DEFAULT_SESSION_TIMEOUTS,
      ),
    ).toEqual({ ok: false, reason: 'expired' });
    expect(
      await loadSession(
        busy.storage,
        busy.made.secret,
        clock(NOW + 12 * 3_600_000 - 500),
        DEFAULT_SESSION_TIMEOUTS,
      ),
    ).toMatchObject({ ok: true });
  });

  it('refuses a session of a disabled user', async () => {
    const f = await fixture({}, { ...user, disabledAt: 1 });
    expect(await loadSession(f.storage, f.made.secret, clock(NOW), DEFAULT_SESSION_TIMEOUTS)).toEqual({
      ok: false,
      reason: 'user_disabled',
    });
  });
});

describe('isRecentAuth', () => {
  it('is true for ten minutes after the last authentication', () => {
    expect(isRecentAuth({ authAt: NOW }, NOW + 599_999)).toBe(true);
    expect(isRecentAuth({ authAt: NOW }, NOW + 600_000)).toBe(false);
    expect(isRecentAuth({ authAt: NOW }, NOW - 1)).toBe(false);
  });
});

describe('setup codes', () => {
  it('are 32 random bytes with a prefix, stored as a hash, and live 30 minutes by default', async () => {
    const created: Array<{ hash: string; expiresAt: number; userId: string | null }> = [];
    const storage = {
      async createSetupCode(row: { hash: string; expiresAt: number; userId: string | null }) {
        created.push(row);
      },
    };
    const issued = await issueSetupCode(
      { storage: storage as never, random },
      {
        id: 'c1',
        now: NOW,
        userId: null,
        createdBy: null,
        audit: {} as never,
      },
    );
    expect(looksLikeSetupCode(issued.code)).toBe(true);
    expect(issued.code).toMatch(/^lbs_[A-Za-z0-9_-]{43}$/);
    expect(created[0]?.hash).toBe(await hashSetupCode(issued.code));
    expect(JSON.stringify(created)).not.toContain(issued.code);
    expect(issued.expiresAt).toBe(NOW + 30 * 60_000);
    for (const minutes of [4, 121, 1.5]) {
      await expect(
        issueSetupCode(
          { storage: storage as never, random },
          { id: 'c', now: NOW, userId: null, createdBy: null, minutes, audit: {} as never },
        ),
      ).rejects.toThrow(RangeError);
    }
    expect(looksLikeSetupCode('lbs_short')).toBe(false);
  });
});
