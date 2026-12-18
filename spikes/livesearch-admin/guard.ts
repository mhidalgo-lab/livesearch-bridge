// SPDX-License-Identifier: Apache-2.0
// Pure helpers of the admin API spike (P0-04): the read-only fetch guard, the gateway signature, scrubbing and the
// schema summary. Nothing here reads the environment or the disk, so it is unit tested (scripts/test/spike-admin.test.ts).
import { webcrypto } from 'node:crypto';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Hosts the spike may call: Adobe's API gateways only, over https. */
const ALLOWED_SUFFIXES = ['.adobe.io', '.adobe.com'] as const;

/** The admin endpoint, checked: https, an Adobe API host, no credentials, query or fragment. Throws otherwise. */
export function checkEndpoint(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('LB_SPIKE_ADMIN_ENDPOINT is not a URL.');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:') throw new Error('LB_SPIKE_ADMIN_ENDPOINT must be https.');
  if (!ALLOWED_SUFFIXES.some((suffix) => host.endsWith(suffix)))
    throw new Error(`LB_SPIKE_ADMIN_ENDPOINT must be on ${ALLOWED_SUFFIXES.join(' or ')}.`);
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    throw new Error('LB_SPIKE_ADMIN_ENDPOINT must not carry credentials, a query or a fragment.');
  return url;
}

/** Strips comments and string literals, so keywords inside them do not count. */
function codeOnly(document: string): string {
  return document
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/#[^\n]*/g, '');
}

/**
 * True when a GraphQL document is read-only: every operation is a `query` (or the anonymous shorthand `{ … }`), and
 * no `mutation` or `subscription` keyword appears anywhere outside strings and comments. Deliberately conservative:
 * a document that merely names a field `mutation` is refused too.
 */
export function isReadOnlyDocument(document: string): boolean {
  if (typeof document !== 'string' || document.trim() === '') return false;
  const code = codeOnly(document);
  if (/\b(mutation|subscription)\b/i.test(code)) return false;
  return /^\s*(query\b|\{)/.test(code) || /^\s*fragment\b/.test(code);
}

/**
 * The only fetch the spike gets: POST to exactly one host, with a JSON body whose `query` is read-only. Anything else
 * throws before it leaves the machine. Redirects are never followed.
 */
export function adminReadonlyFetch(endpoint: URL, inner: FetchLike = fetch): FetchLike {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== endpoint.origin || url.pathname !== endpoint.pathname)
      throw new Error('spike: refused a request outside the configured admin endpoint');
    if ((init?.method ?? 'GET').toUpperCase() !== 'POST') throw new Error('spike: only POST is allowed');
    const body = typeof init?.body === 'string' ? init.body : '';
    let query: unknown;
    try {
      query = (JSON.parse(body) as { query?: unknown }).query;
    } catch {
      throw new Error('spike: the body must be JSON');
    }
    if (typeof query !== 'string' || !isReadOnlyDocument(query))
      throw new Error('spike: only read-only GraphQL queries are allowed');
    return inner(url.href, { ...init, redirect: 'manual' });
  };
}

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

/**
 * Signs a compact JWT with an RSA private key (PKCS#8 PEM), RS256. The claims come from the recipe the person fills
 * after `discover.ts`; `{{now}}` and `{{now+N}}` in a numeric claim become epoch seconds.
 */
export async function signGatewayJwt(
  privateKeyPem: string,
  claims: Readonly<Record<string, unknown>>,
  nowSeconds: number,
  header: Readonly<Record<string, unknown>> = {},
): Promise<string> {
  const der = Buffer.from(
    // PEM armour lines (BEGIN and END), written as a pattern so the source holds no key marker.
    privateKeyPem.replace(/-{5}(?:BEGIN|END) [A-Z ]*KEY-{5}/g, '').replace(/\s+/g, ''),
    'base64',
  );
  const key = await webcrypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const resolved: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(claims)) {
    const m = typeof value === 'string' ? /^\{\{now(?:\+(\d+))?\}\}$/.exec(value) : null;
    resolved[name] = m ? nowSeconds + Number(m[1] ?? 0) : value;
  }
  const encode = (part: unknown) => b64url(new TextEncoder().encode(JSON.stringify(part)));
  const input = `${encode({ alg: 'RS256', typ: 'JWT', ...header })}.${encode(resolved)}`;
  const signature = await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

/**
 * Upstream text made safe to record: every secret and identifier the run used is replaced, then any UUID, long hex
 * run, JWT-looking string or e-mail address. RESULTS.md records behaviour only.
 */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join('<redacted>');
  return out
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<jwt>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[0-9a-f]{24,}\b/gi, '<hex>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .slice(0, 500);
}

interface IntrospectedType {
  readonly name?: string;
  readonly kind?: string;
  readonly fields?: ReadonlyArray<{ readonly name?: string }> | null;
}

export interface SchemaSummary {
  readonly queryFields: readonly string[];
  readonly mutationFields: readonly string[];
  /** Type names that look like the admin surface the spike is after (Adobe's own names, not store data). */
  readonly interestingTypes: readonly string[];
  readonly typeCount: number;
}

/** A GraphQL name (spec grammar); anything else from upstream is dropped rather than recorded. */
const NAME_RE = /^[_A-Za-z][_0-9A-Za-z]{0,99}$/;
const INTERESTING = /synonym|rule|merch|facet|boost|bury|pin|analytic|perform|metric|sync|feed|index|config/i;

/** Summarises an introspection answer (`__schema`) to names only. */
export function summarizeSchema(schema: unknown): SchemaSummary | undefined {
  const s = schema as
    | {
        queryType?: { name?: string } | null;
        mutationType?: { name?: string } | null;
        types?: readonly IntrospectedType[];
      }
    | undefined;
  if (s === undefined || s === null || !Array.isArray(s.types)) return undefined;
  const byName = new Map<string, IntrospectedType>(s.types.map((t) => [t.name ?? '', t]));
  const fieldsOf = (name: string | undefined): string[] =>
    name === undefined
      ? []
      : (byName.get(name)?.fields ?? [])
          .map((f) => f.name ?? '')
          .filter((n) => NAME_RE.test(n))
          .sort();
  return {
    queryFields: fieldsOf(s.queryType?.name ?? undefined),
    mutationFields: fieldsOf(s.mutationType?.name ?? undefined),
    interestingTypes: s.types
      .map((t) => t.name ?? '')
      .filter((n) => NAME_RE.test(n) && !n.startsWith('__') && INTERESTING.test(n))
      .sort(),
    typeCount: s.types.length,
  };
}

/** The sizes of an answer's top-level fields: array lengths, or the kind of value. Never the values. */
export function shapeOf(data: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (data === null || typeof data !== 'object') return out;
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) out[key] = `array(${value.length})`;
    else if (value === null) out[key] = 'null';
    else if (typeof value === 'object') {
      const inner = Object.entries(value as Record<string, unknown>)
        .map(([k, v]) => `${k}:${Array.isArray(v) ? `array(${v.length})` : v === null ? 'null' : typeof v}`)
        .slice(0, 12)
        .join(', ');
      out[key] = `object{${inner}}`;
    } else out[key] = typeof value;
  }
  return out;
}
