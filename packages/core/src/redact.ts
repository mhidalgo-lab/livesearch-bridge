// SPDX-License-Identifier: Apache-2.0
// Central secret redaction (THREAT_MODEL T3). Every log line and error message passes through it. Every pattern is
// linear in its input (bounded repetition), because upstream text reaches it and must not be able to stall it.

export const REDACTED = '[REDACTED]';

const VALUE_PATTERNS: ReadonlyArray<[RegExp, (match: string, ...groups: string[]) => string]> = [
  // Bearer credentials in headers or messages.
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=:-]{8,}/gi, (_m, scheme) => `${scheme} ${REDACTED}`],
  // Other `Authorization` headers. After a well-known scheme anything goes; after another word only what looks like a
  // credential (long, or with a digit or `=`), so that prose stays; without a scheme only something long.
  [
    /(authorization\\?"?\s{0,4}[:=]\s{0,4}\\?"?(?:basic|digest|token|api-?key))\s{1,4}[^\s",;}]+/gi,
    (_m, head) => `${head} ${REDACTED}`,
  ],
  [
    /(authorization\\?"?\s{0,4}[:=]\s{0,4}\\?"?[A-Za-z][A-Za-z0-9-]{0,30})\s{1,4}(?=[^\s",;}]{12}|[^\s",;}]{0,11}[0-9=])[^\s",;}]+/gi,
    (_m, head) => `${head} ${REDACTED}`,
  ],
  [
    /(authorization\\?"?\s{0,4}[:=]\s{0,4}\\?"?)[A-Za-z0-9._~+/=:-]{16,}(?!\s{1,4}\[REDACTED\])/gi,
    (_m, head) => `${head}${REDACTED}`,
  ],
  // Master keys, also the comma-separated list of a rotation. Shorter words are a message about the setting.
  [
    /(master[_-]?keys?\\?"?\s{0,4}[:=]\s{0,4}\\?"?)[A-Za-z0-9+/=_,-]{16,}/gi,
    (_m, head) => `${head}${REDACTED}`,
  ],
  // key/value assignments: x-api-key: v, apiKey=v, LB_API_KEY=v, private_key=v, x-gw-signature: v.
  [
    /([A-Za-z0-9_.-]{0,40}?(?:api[_-]?key|private[_-]?key|passw(?:or)?d|secret|token|credentials?|signature|cookie))(\\?"?\s*[:=]\s*\\?"?)([^\s",;}&]+)/gi,
    (_m, name, sep) => `${name}${sep}${REDACTED}`,
  ],
];

const FREE_TEXT_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // JSON web tokens (the admin API's signed gateway tokens), also one cut short at the end of the text.
  [
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.(?:[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|[A-Za-z0-9_-]*$)/g,
    '[REDACTED_JWT]',
  ],
  // Device, OAuth access and OAuth refresh tokens of the team server (`lbt_`, `lba_`, `lbr_`), bare in free text.
  [/(?<![A-Za-z0-9_])lb[tar]_[a-z2-7]{8}_[A-Za-z0-9_-]{43,200}/g, '[REDACTED_TOKEN]'],
  // Setup codes and webhook signing secrets, bare in free text.
  [/(?<![A-Za-z0-9_])(?:lbs|whsec)_[A-Za-z0-9_-]{43,200}/g, '[REDACTED_TOKEN]'],
  // Sealed stored secrets (`v1.{kid}.{nonce}.{ciphertext}`): not a key, but never something to print.
  [/(?<![A-Za-z0-9_.-])v1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{1,16384}/g, '[REDACTED_SEALED]'],
  // PEM private key bodies.
  [
    /-----BEGIN [A-Z ]{0,20}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,20}PRIVATE KEY-----|$)/g,
    '[REDACTED_PEM]',
  ],
  // Credentials in URLs: scheme://user:password@host, the user optional.
  [/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/:@]*:[^\s/@]+@/gi, '$1[REDACTED]@'],
];

/** Removes secrets from free text. Values registered with `withKnownSecrets` are removed wherever they appear. */
export function redact(text: string, known: readonly string[] = []): string {
  let out = text;
  for (const secret of known) {
    if (secret.length >= 8) out = out.split(secret).join(REDACTED);
  }
  for (const [re, replace] of VALUE_PATTERNS) out = out.replace(re, replace as never);
  for (const [re, replace] of FREE_TEXT_PATTERNS) out = out.replace(re, replace);
  return out;
}

const SECRET_KEY_RE =
  /api[_-]?key|private[_-]?key|master[_-]?key|passw(?:or)?d|secret|token|authorization|signature|cookie/i;

/** Redacts a structured value: secret-looking keys lose their value, strings are redacted, depth is bounded. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[DEPTH]';
  if (typeof value === 'string') return redact(value);
  if (value instanceof Error) return { name: value.name, message: redact(value.message) };
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? REDACTED : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}
