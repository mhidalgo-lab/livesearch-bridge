// SPDX-License-Identifier: Apache-2.0
// Who may sign in (ADR-0017): a table of (known identity, known email, allowlist, auto-provisioning) -> decision.
import type { UserRow } from '@livesearch-bridge/storage';
import { describe, expect, it } from 'vitest';
import {
  decideLogin,
  EMPTY_LOGIN_POLICY,
  type LoginLookups,
  type LoginPolicy,
  matchAllowlist,
  type VerifiedIdentity,
} from '../../src/index.ts';

const user = (id: string, over: Partial<UserRow> = {}): UserRow => ({
  id,
  email: `${id}@example.test`,
  name: id,
  role: 'member',
  disabledAt: null,
  createdAt: 0,
  ...over,
});

const identity = (over: Partial<VerifiedIdentity> = {}): VerifiedIdentity => ({
  provider: 'google',
  subject: 'sub-1',
  email: 'ann@example.test',
  emailVerified: true,
  displayName: 'Ann',
  ...over,
});

function lookups(opts: { bound?: UserRow; byEmail?: UserRow; hasIdentity?: boolean } = {}): LoginLookups {
  return {
    findIdentity: async () => (opts.bound === undefined ? undefined : { user: opts.bound }),
    findUserByEmail: async () => opts.byEmail,
    hasIdentityFor: async () => opts.hasIdentity === true,
  };
}

const policy = (over: Partial<LoginPolicy> = {}): LoginPolicy => ({ ...EMPTY_LOGIN_POLICY, ...over });

describe('matchAllowlist', () => {
  it('matches exact addresses and exact domains only', () => {
    const p = policy({ emails: ['ann@example.test'], domains: ['corp.test'] });
    expect(matchAllowlist(p, identity())).toBe('email');
    expect(matchAllowlist(p, identity({ email: 'bob@corp.test' }))).toBe('domain');
    expect(matchAllowlist(p, identity({ email: 'bob@sub.corp.test' }))).toBeNull();
    expect(matchAllowlist(p, identity({ email: 'bob@evilcorp.test' }))).toBeNull();
    expect(matchAllowlist(p, identity({ email: 'bob@corp.test.evil.test' }))).toBeNull();
    expect(matchAllowlist(policy(), identity())).toBeNull();
  });
});

describe('decideLogin', () => {
  it('signs in an identity that is bound to an enabled user, whatever the allowlist says today', async () => {
    const u = user('u1');
    const d = await decideLogin(
      lookups({ bound: u }),
      identity(),
      policy({ emails: ['other@example.test'] }),
    );
    expect(d).toEqual({ ok: true, outcome: 'existing', user: u });
  });

  it('refuses a bound identity whose user is disabled', async () => {
    const d = await decideLogin(lookups({ bound: user('u1', { disabledAt: 5 }) }), identity(), policy());
    expect(d).toEqual({ ok: false, reason: 'user_disabled' });
  });

  it('binds the identity to a pre-created user with the same verified email', async () => {
    const u = user('u1', { email: 'ann@example.test' });
    expect(await decideLogin(lookups({ byEmail: u }), identity(), policy())).toEqual({
      ok: true,
      outcome: 'link',
      user: u,
    });
  });

  it('applies the allowlist, when there is one, to the bind by email', async () => {
    const u = user('u1');
    const allowing = policy({ domains: ['example.test'] });
    expect((await decideLogin(lookups({ byEmail: u }), identity(), allowing)).ok).toBe(true);
    const other = policy({ domains: ['corp.test'] });
    expect(await decideLogin(lookups({ byEmail: u }), identity(), other)).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
  });

  it('never moves an account between identities: a user with another identity of the provider is a conflict', async () => {
    const d = await decideLogin(lookups({ byEmail: user('u1'), hasIdentity: true }), identity(), policy());
    expect(d).toEqual({ ok: false, reason: 'identity_conflict' });
  });

  it('refuses a disabled user found by email', async () => {
    const d = await decideLogin(lookups({ byEmail: user('u1', { disabledAt: 1 }) }), identity(), policy());
    expect(d).toEqual({ ok: false, reason: 'user_disabled' });
  });

  it('refuses an unknown person by default', async () => {
    expect(await decideLogin(lookups(), identity(), policy())).toEqual({ ok: false, reason: 'not_allowed' });
    expect(await decideLogin(lookups(), identity(), policy({ domains: ['example.test'] }))).toEqual({
      ok: false,
      reason: 'not_provisioned',
    });
  });

  it('provisions a member only with an allowlist match and auto-provisioning on', async () => {
    const on = policy({ emails: ['ann@example.test'], autoProvision: 'member' });
    expect(await decideLogin(lookups(), identity(), on)).toEqual({
      ok: true,
      outcome: 'provision',
      role: 'member',
    });
    expect(await decideLogin(lookups(), identity({ email: 'bob@example.test' }), on)).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
    // Auto-provisioning without an allowlist admits nobody (the configuration refuses it at startup too).
    expect(await decideLogin(lookups(), identity(), policy({ autoProvision: 'member' }))).toEqual({
      ok: false,
      reason: 'not_allowed',
    });
  });

  it('answers with our own reason codes only', async () => {
    const d = await decideLogin(lookups(), identity({ displayName: 'Mallory <script>' }), policy());
    expect(JSON.stringify(d)).not.toContain('Mallory');
  });
});
