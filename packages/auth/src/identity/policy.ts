// SPDX-License-Identifier: Apache-2.0
// Who may sign in (ADR-0017). Deny by default. This module decides; the caller writes (in one batch with the audit row):
// 1. An identity already bound (provider, subject) signs in as its user, unless the user is disabled.
// 2. Else a user with this verified email that has no identity for this provider yet (created by the CLI or the admin
//    API) is bound to it, if the allowlist (when set) admits the email. A user that holds another identity of this
//    provider is a conflict and refused: an email alone never moves an account between identities.
// 3. Else (unknown person) only when the allowlist matches AND auto-provisioning is on: a new `member`, never an
//    owner or admin.
// A setup code makes the identity an owner or admin binding and skips the allowlist; the caller checks and consumes it.
import type { Role, UserRow } from '@livesearch-bridge/storage';
import type { VerifiedIdentity } from './types.ts';

export type AutoProvision = 'off' | 'member';

export interface LoginPolicy {
  /** Exact addresses (lower case). */
  readonly emails: readonly string[];
  /** Email domains (lower case, exact: `example.com` does not admit `sub.example.com`). */
  readonly domains: readonly string[];
  /** Create `member` users for allowlisted identities without a user record. Default `off`. */
  readonly autoProvision: AutoProvision;
}

export const EMPTY_LOGIN_POLICY: LoginPolicy = Object.freeze({
  emails: Object.freeze([]),
  domains: Object.freeze([]),
  autoProvision: 'off',
});

export const hasAllowlist = (policy: LoginPolicy): boolean =>
  policy.emails.length + policy.domains.length > 0;

export type AllowlistMatch = 'email' | 'domain';

export function matchAllowlist(policy: LoginPolicy, identity: VerifiedIdentity): AllowlistMatch | null {
  if (!identity.emailVerified) return null;
  const email = identity.email.toLowerCase();
  if (policy.emails.includes(email)) return 'email';
  const at = email.lastIndexOf('@');
  if (at > 0 && policy.domains.includes(email.slice(at + 1))) return 'domain';
  return null;
}

/** Our own reason codes: they go to the audit row, never to the browser. */
export type LoginDenyReason =
  /** The allowlist is set and does not admit the email. */
  | 'not_allowed'
  /** Unknown person and auto-provisioning is off, or there is no allowlist to provision from. */
  | 'not_provisioned'
  /** The email belongs to a user that is bound to another identity of this provider. */
  | 'identity_conflict'
  | 'user_disabled';

export type LoginDecision =
  /** The identity is bound to this enabled user already. */
  | { readonly ok: true; readonly outcome: 'existing'; readonly user: UserRow }
  /** Bind the identity to this existing user (no identity of the provider yet). */
  | { readonly ok: true; readonly outcome: 'link'; readonly user: UserRow }
  /** Create a new user with this role and bind the identity. */
  | { readonly ok: true; readonly outcome: 'provision'; readonly role: Extract<Role, 'member'> }
  | { readonly ok: false; readonly reason: LoginDenyReason };

export interface LoginLookups {
  /** The identity and its user, if (provider, subject) is bound. */
  findIdentity(provider: string, subject: string): Promise<{ user: UserRow } | undefined>;
  findUserByEmail(email: string): Promise<UserRow | undefined>;
  /** True when the user holds an identity for the provider. */
  hasIdentityFor(userId: string, provider: string): Promise<boolean>;
}

const deny = (reason: LoginDenyReason): LoginDecision => ({ ok: false, reason });

/** Map a verified identity to a decision (see the file comment). Never throws for policy reasons. */
export async function decideLogin(
  lookups: LoginLookups,
  identity: VerifiedIdentity,
  policy: LoginPolicy,
): Promise<LoginDecision> {
  if (!identity.emailVerified) return deny('not_allowed');
  const email = identity.email.toLowerCase();
  const bound = await lookups.findIdentity(identity.provider, identity.subject);
  if (bound !== undefined) {
    // A bound identity signs in whatever the allowlist says today: the person was admitted when it was bound.
    return bound.user.disabledAt !== null
      ? deny('user_disabled')
      : { ok: true, outcome: 'existing', user: bound.user };
  }
  const allowed = !hasAllowlist(policy) || matchAllowlist(policy, identity) !== null;
  const byEmail = await lookups.findUserByEmail(email);
  if (byEmail !== undefined) {
    if (byEmail.disabledAt !== null) return deny('user_disabled');
    if (await lookups.hasIdentityFor(byEmail.id, identity.provider)) return deny('identity_conflict');
    if (!allowed) return deny('not_allowed');
    return { ok: true, outcome: 'link', user: byEmail };
  }
  if (!hasAllowlist(policy) || matchAllowlist(policy, identity) === null) return deny('not_allowed');
  if (policy.autoProvision === 'off') return deny('not_provisioned');
  return { ok: true, outcome: 'provision', role: 'member' };
}
