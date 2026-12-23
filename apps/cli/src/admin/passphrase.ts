// SPDX-License-Identifier: Apache-2.0
// The passphrase of an encrypted config bundle (ADR-0026): where it comes from, and the scrypt that turns it into a
// key. It comes from a hidden prompt, a file or an environment variable, never from an argument.
import { scrypt } from 'node:crypto';
import { statSync } from 'node:fs';
import type { DeriveKey } from '@livesearch-bridge/auth';
import { UsageError } from './args.ts';
import { plain } from './output.ts';
import type { SecretSource } from './secret-input.ts';

export const MIN_PASSPHRASE_LENGTH = 12;

export interface PassphraseSource {
  readonly file: string | undefined;
  readonly envName: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly secrets: SecretSource;
  readonly readFile: (path: string) => string;
  readonly warn: (text: string) => void;
}

/** `confirm`: a new bundle, so a typed passphrase is asked twice and must be long enough. */
export async function passphrase(from: PassphraseSource, confirm: boolean): Promise<string> {
  const { file, envName } = from;
  if (file !== undefined && envName !== undefined) {
    throw new UsageError('Give one of --passphrase-file and --passphrase-env, not both.');
  }
  let value: string;
  if (file !== undefined) {
    try {
      value = from.readFile(file).replace(/[\r\n]+$/, '');
    } catch {
      throw new UsageError(`Cannot read the passphrase file ${plain(file)}.`);
    }
    warnIfShared(file, from.warn);
  } else if (envName !== undefined) {
    value = from.env[envName] ?? '';
    if (value === '') throw new UsageError(`The environment variable ${plain(envName)} is not set.`);
  } else {
    const ask = (label: string): Promise<string> => {
      const asked = from.secrets.prompt(label);
      if (asked === undefined) {
        throw new UsageError(
          'There is no terminal to ask for the passphrase. Use --passphrase-file or --passphrase-env.',
        );
      }
      return asked;
    };
    value = await ask('Passphrase');
    if (confirm && (await ask('Passphrase again')) !== value) {
      throw new UsageError('The two passphrases differ.');
    }
  }
  if (value === '') throw new UsageError('The passphrase is empty.');
  if (confirm && value.length < MIN_PASSPHRASE_LENGTH) {
    throw new UsageError(`The passphrase must have at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  return value;
}

function warnIfShared(path: string, warn: (text: string) => void): void {
  if (process.platform === 'win32') return;
  try {
    if ((statSync(path).mode & 0o077) !== 0) {
      warn('The passphrase file is readable by other users; restrict it with chmod 600.');
    }
  } catch {
    // Read above; a file that vanished since needs no warning.
  }
}

/** Node's scrypt (memory-hard) over the NFKC form of the passphrase, so the same words typed elsewhere match. */
export const deriveKeyFrom =
  (text: string): DeriveKey =>
  (salt, { n, r, p }) =>
    new Promise((resolve, reject) => {
      scrypt(text.normalize('NFKC'), salt, 32, { N: n, r, p, maxmem: 256 * n * r }, (error, key) => {
        if (error) reject(error);
        else resolve(new Uint8Array(key));
      });
    });
