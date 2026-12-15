// SPDX-License-Identifier: Apache-2.0
/** A fresh master key (base64 of 32 random bytes). Generated, never a literal. */
export const randomKey = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
export const randomSecret = (): string => `${crypto.randomUUID()}${crypto.randomUUID()}`;
