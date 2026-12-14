// SPDX-License-Identifier: Apache-2.0
import { REDACTED } from './redact.ts';

/** `util.inspect` hook (Node); a plain global symbol, so no `node:util` import is needed. */
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

/**
 * Holds a secret (an API key) so that it cannot leak through logging, string interpolation, JSON serialisation or
 * `util.inspect` (THREAT_MODEL T3). The only way to read it is `reveal()`, called where the value goes on the wire.
 */
export class Secret {
  readonly #value: string;
  #fingerprint: string | undefined;

  constructor(value: string) {
    this.#value = value;
    Object.defineProperty(this, INSPECT_CUSTOM, { value: () => REDACTED, enumerable: false });
  }

  reveal(): string {
    return this.#value;
  }

  /** The last four characters, for `whoami` and `doctor` ("…a1b2"). Never more. */
  hint(): string {
    return this.#value.length >= 12 ? `…${this.#value.slice(-4)}` : '…';
  }

  /**
   * A one-way fingerprint (16 hex characters of SHA-256) that tells two secrets apart without revealing either, for
   * cache keys. Not a hint: never shown to anyone.
   */
  async fingerprint(): Promise<string> {
    if (this.#fingerprint === undefined) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(this.#value));
      this.#fingerprint = Array.from(new Uint8Array(digest).slice(0, 8), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
    }
    return this.#fingerprint;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }
}
