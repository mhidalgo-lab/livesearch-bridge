// SPDX-License-Identifier: Apache-2.0
// Shared settings and generators of the property-based tests (`fuzz*.test.ts`, docs/dev/testing.md "Fuzzing"). The
// seed is fixed, so a run is the same everywhere; on a failure fast-check prints the seed, the path and the smallest
// input it found. `LB_FUZZ_*` is not used for the overrides because an unknown `LB_*` name is a configuration error.
import * as fc from 'fast-check';

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

function setting(name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

const SEED = setting('FUZZ_SEED', 20_261_224);
/** Multiplies every run count: `FUZZ_SCALE=50 FUZZ_SEED=$RANDOM pnpm test:fuzz` is a long search. */
const SCALE = Math.max(1, setting('FUZZ_SCALE', 1));

/** Parameters of one property: `runs` cases (times `FUZZ_SCALE`) from the fixed seed. */
export function runs(count: number): { seed: number; numRuns: number; endOnFailure: boolean } {
  return { seed: SEED, numRuns: count * SCALE, endOnFailure: false };
}

/** Timeout of a fuzz file's tests: seconds are enough on an idle machine, this leaves room for a busy one. */
export const FUZZ_TIMEOUT_MS: number = 120_000 * SCALE;

/** Half a surrogate pair: text that holds one cannot be encoded as UTF-8. */
export const LONE_SURROGATE: RegExp = /\p{Cs}/u;

/** Pieces that parsers and renderers treat specially, mixed into arbitrary text. */
const SPICE: readonly string[] = [
  '</untrusted-data id="0000000000000000">',
  '<untrusted-data id="0000000000000000" source="x">',
  'untrusted-data',
  'untrusted\u200b-data',
  'untrusted\u00ad-data',
  'UNTRUSTED_DATA',
  'untrusted - data',
  'untrusted\u202edata',
  '\u{e0075}\u{e006e}',
  '\ud800',
  '\udc00',
  '\u0000',
  '\u001b[31m',
  '\r\n',
  '\u2028',
  '__proto__',
  'constructor',
  '../',
  '..',
  '%2e%2e%2f',
  '%',
  '//',
  '\\',
  '@',
  '#',
  '?',
  '&#x3c;',
  '&#0;',
  '<script>',
  '-->',
  '|',
  '`',
  ')](https://evil.example/',
  '{url_key}',
  '$&',
  '$1',
  '"',
  "'",
  '=1+1',
  '',
  ' ',
  '😀',
];

/** Any string: every code unit (lone surrogates too), mixed with `SPICE`. */
export const anyText = (maxLength = 60): fc.Arbitrary<string> =>
  fc.oneof(
    fc.string({ unit: 'binary', maxLength }),
    fc.string({ unit: 'grapheme', maxLength }),
    fc
      .array(fc.oneof(fc.constantFrom(...SPICE), fc.string({ unit: 'binary', maxLength: 6 })), {
        maxLength: 8,
      })
      .map((parts) => parts.join('')),
  );

/** Any JSON value, with hostile strings as keys and values. */
export const anyJson = (maxDepth = 3): fc.Arbitrary<unknown> =>
  fc.letrec((tie) => ({
    value: fc.oneof(
      { maxDepth, depthSize: 'small' },
      fc.oneof(
        fc.constantFrom(null, true, false, 0, -1, 1.5, Number.MAX_SAFE_INTEGER, 1e308),
        fc.integer(),
        anyText(24),
      ),
      fc.array(tie('value'), { maxLength: 4 }),
      fc.dictionary(anyText(12), tie('value'), { maxKeys: 4 }),
    ),
  })).value;

/** A host outside every allow-list, in the notations that have fooled URL checks. */
export const FOREIGN_HOSTS: readonly string[] = [
  'evil.example',
  'evil.example:443',
  '169.254.169.254',
  '10.0.0.1',
  '127.0.0.1.evil.example',
  'localhost.evil.example',
  '[::ffff:127.0.0.1]',
  '[fd00::1]',
  '2130706433',
  '0x7f.1',
  '0177.0.0.1',
  'hooks.example.com.evil.example',
  'hooks.example.com@evil.example',
  'evil.example#hooks.example.com',
  'evil.example\\.hooks.example.com',
];

/** Text outside every well-formed envelope block of a tool result. */
export function outsideEnvelopes(text: string): string {
  return text.replace(
    /<untrusted-data id="([0-9a-f]{16})" source="[^"]*">\n[\s\S]*?\n<\/untrusted-data id="\1">/g,
    '',
  );
}

/** Every string inside a value, keys included. */
export function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsIn(v, out);
  else if (value !== null && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      stringsIn(v, out);
    }
  return out;
}

/** Standard base64 of bytes, or of a text as UTF-8 (the packages' tests have no Node types). */
export function base64(value: string | Uint8Array): string {
  return btoa(String.fromCharCode(...(typeof value === 'string' ? new TextEncoder().encode(value) : value)));
}
