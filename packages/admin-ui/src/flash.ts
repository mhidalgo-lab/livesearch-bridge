// SPDX-License-Identifier: Apache-2.0
// Flash messages for Post/Redirect/Get. The cookie carries a message *code* from this fixed catalogue, never text:
// nothing a request supplies is ever shown back through it.

export type FlashKind = 'success' | 'info' | 'error';

export interface FlashMessage {
  readonly kind: FlashKind;
  readonly text: string;
}

/** Every flash code. Screens add theirs here and in the catalogue below. */
export type FlashCode =
  | 'saved'
  | 'created'
  | 'deleted'
  | 'approved'
  | 'revoked'
  | 'checked'
  | 'disabled'
  | 'enabled'
  | 'signed_out_everywhere'
  | 'check_ok'
  | 'check_empty'
  | 'check_auth'
  | 'check_forbidden'
  | 'check_rejected'
  | 'check_unreachable'
  | 'check_failed'
  | 'check_needs_scope'
  | 'check_too_soon'
  | 'saved_check_later'
  | 'invalid'
  | 'not_found'
  | 'not_allowed'
  | 'conflict'
  | 'rate_limited'
  | 'unavailable'
  | 'failed'
  | 'change_applied'
  | 'change_failed'
  | 'change_unknown'
  | 'change_rejected'
  | 'change_conflict'
  | 'change_limited';

/** Every flash message the panel can show. */
export const FLASH_MESSAGES: Readonly<Record<FlashCode, FlashMessage>> = Object.freeze({
  saved: { kind: 'success', text: 'Saved.' },
  created: { kind: 'success', text: 'Created.' },
  deleted: { kind: 'success', text: 'Deleted.' },
  approved: { kind: 'success', text: 'Approved. People can now connect this app.' },
  revoked: { kind: 'success', text: 'Revoked. It stopped working at once.' },
  checked: { kind: 'info', text: 'Checked. The status is shown below.' },
  disabled: { kind: 'success', text: 'Disabled.' },
  enabled: { kind: 'success', text: 'Enabled.' },
  signed_out_everywhere: { kind: 'success', text: 'Every browser session of yours has ended.' },
  check_ok: { kind: 'success', text: 'Check passed: Live Search accepted the key.' },
  check_empty: {
    kind: 'info',
    text: 'Live Search accepted the key, but this scope sees no products. Check the store and store view codes, and that catalog data is synced to this data space.',
  },
  check_auth: {
    kind: 'error',
    text: 'Check failed: Live Search refused the credentials (HTTP 401). The environment id is probably wrong, or it does not belong to the environment the scope names.',
  },
  check_forbidden: {
    kind: 'error',
    text: 'Check failed: Live Search refused the key (HTTP 403). It may be revoked, mistyped, or not allowed for this environment id.',
  },
  check_rejected: {
    kind: 'error',
    text: 'Check failed: Live Search rejected the request. The API kind or the environment of the scope probably does not match this data space.',
  },
  check_unreachable: {
    kind: 'info',
    text: 'The key could not be checked: Live Search is limiting requests, could not be reached or did not answer in time. Try again later.',
  },
  check_failed: {
    kind: 'error',
    text: 'The check failed. Look at the status of the credential and try again.',
  },
  check_needs_scope: {
    kind: 'error',
    text: 'No scope uses this credential yet. Name a scope to check it against.',
  },
  check_too_soon: {
    kind: 'info',
    text: 'This was checked a moment ago, so it was not checked again. Wait a few seconds and try again.',
  },
  saved_check_later: {
    kind: 'success',
    text: 'Saved. It was checked a moment ago, so the new settings are not checked yet: use Check now in a few seconds.',
  },
  invalid: { kind: 'error', text: 'Some of what you entered is not valid. Check it and try again.' },
  not_found: { kind: 'error', text: 'That item no longer exists.' },
  not_allowed: {
    kind: 'error',
    text: "Your role does not allow that. Some changes need an owner: admin key pairs, everything that allows writes, and anything that decides who can read the store's admin data (the admin group on a workspace or grant, a workspace's scopes, deleting a scope with an admin key pair).",
  },
  conflict: { kind: 'error', text: 'That conflicts with the current state. Check it and try again.' },
  rate_limited: { kind: 'error', text: 'Too many requests. Wait a minute and try again.' },
  unavailable: {
    kind: 'error',
    text: 'The service is unavailable right now. Nothing changed. Try again in a moment.',
  },
  failed: { kind: 'error', text: 'That did not work. Try again in a moment.' },
  change_applied: { kind: 'success', text: 'Approved and applied.' },
  change_failed: { kind: 'error', text: 'Approved, but nothing was changed. The outcome is shown below.' },
  change_unknown: {
    kind: 'error',
    text: 'The outcome could not be confirmed. Check the current state of the store before proposing this change again.',
  },
  change_rejected: { kind: 'success', text: 'Rejected. Nothing was changed.' },
  change_conflict: {
    kind: 'error',
    text: 'That was not done: the change is no longer in a state that allows it. Its status is shown below.',
  },
  change_limited: {
    kind: 'error',
    text: 'Nothing was sent: there were too many requests, or the write limit of this hour is reached. Try again later.',
  },
});

const SECURE_NAME = '__Host-lb_flash';
const PLAIN_NAME = 'lb_flash';
/** A flash survives one redirect, not a later visit. */
const FLASH_MAX_AGE = 60;

export const flashCookieName = (secure: boolean): string => (secure ? SECURE_NAME : PLAIN_NAME);

const isFlashCode = (code: string): code is FlashCode => Object.hasOwn(FLASH_MESSAGES, code);

/** `Set-Cookie` value that shows `code` on the next page. */
export function flashCookie(code: FlashCode, secure: boolean): string {
  return `${flashCookieName(secure)}=${code}; Path=/; Max-Age=${FLASH_MAX_AGE}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/** `Set-Cookie` value that removes the flash once shown. */
export function clearFlashCookie(secure: boolean): string {
  return `${flashCookieName(secure)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * The flash this request carries: `present` when the cookie is there at all (it must then be cleared), `message` only
 * for a known code. A cookie named twice shows nothing.
 */
export function readFlash(
  cookieHeader: string | undefined,
  secure: boolean,
): { readonly present: boolean; readonly message: FlashMessage | null } {
  if (cookieHeader === undefined) return { present: false, message: null };
  const name = flashCookieName(secure);
  let found: string | undefined;
  for (const part of cookieHeader.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      if (found !== undefined) return { present: true, message: null };
      found = part.slice(i + 1).trim();
    }
  }
  if (found === undefined) return { present: false, message: null };
  return { present: true, message: isFlashCode(found) ? FLASH_MESSAGES[found] : null };
}

/** Whether cookies are `Secure` and `__Host-` prefixed: when the public URL is https. */
export const secureCookiesFor = (publicUrl: string): boolean => publicUrl.startsWith('https:');
