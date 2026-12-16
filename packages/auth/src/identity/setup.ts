// SPDX-License-Identifier: Apache-2.0
// Setup codes (ADR-0017): one-time, short-lived codes that bind an identity to an owner or admin (the first owner
// included). A code is 32 random bytes, `lbs_` + base64url. Only its SHA-256 is stored. It is typed into a form and sent
// as a POST body, so it never travels in a URL, a log line or a referrer.
import type { Random } from '@livesearch-bridge/core';
import type { NewAuditRow, SetupCodeRow, Storage } from '@livesearch-bridge/storage';
import { toBase64Url } from '../encoding.ts';
import { sha256Hex } from './login.ts';

export const SETUP_CODE_DEFAULT_MINUTES = 30;
export const SETUP_CODE_MIN_MINUTES = 5;
export const SETUP_CODE_MAX_MINUTES = 120;
const SETUP_CODE_RE = /^lbs_[A-Za-z0-9_-]{43}$/;

/** True for text shaped like a setup code (checked before any storage read). */
export const looksLikeSetupCode = (text: string): boolean => SETUP_CODE_RE.test(text);

export const hashSetupCode = (code: string): Promise<string> => sha256Hex(code);

/** Normalises what a person typed: surrounding spaces and line breaks (a paste) are dropped. */
export const cleanSetupCode = (text: string): string => text.trim();

export interface IssuedSetupCode {
  /** Shown once, never stored. */
  readonly code: string;
  readonly id: string;
  readonly expiresAt: number;
}

export interface IssueSetupCodeInput {
  readonly id: string;
  readonly now: number;
  /** The owner or admin the code binds; null = the first owner, or the only owner without an identity. */
  readonly userId: string | null;
  readonly createdBy: string | null;
  /** Default 30; 5 to 120. */
  readonly minutes?: number;
  /** The audit row, written in the same batch. */
  readonly audit: NewAuditRow;
}

/** Creates a setup code and its audit row. Throws `RangeError` for a lifetime outside 5 to 120 minutes. */
export async function issueSetupCode(
  deps: { readonly storage: Pick<Storage, 'createSetupCode'>; readonly random: Random },
  input: IssueSetupCodeInput,
): Promise<IssuedSetupCode> {
  const minutes = input.minutes ?? SETUP_CODE_DEFAULT_MINUTES;
  if (!Number.isInteger(minutes) || minutes < SETUP_CODE_MIN_MINUTES || minutes > SETUP_CODE_MAX_MINUTES) {
    throw new RangeError(
      `A setup code lives ${SETUP_CODE_MIN_MINUTES} to ${SETUP_CODE_MAX_MINUTES} minutes.`,
    );
  }
  const code = `lbs_${toBase64Url(deps.random.bytes(32))}`;
  const row: SetupCodeRow = {
    id: input.id,
    hash: await hashSetupCode(code),
    userId: input.userId,
    createdBy: input.createdBy,
    createdAt: input.now,
    expiresAt: input.now + minutes * 60_000,
    usedAt: null,
  };
  await deps.storage.createSetupCode(row, { audit: input.audit });
  return { code, id: row.id, expiresAt: row.expiresAt };
}
