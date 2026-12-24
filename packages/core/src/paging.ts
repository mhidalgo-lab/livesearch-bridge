// SPDX-License-Identifier: Apache-2.0
// One paging contract (docs/dev/tool-conventions.md, "Paging"): `limit` and `cursor` in, `nextCursor` out, present
// only when more rows exist. The cursor is opaque base64url JSON. It carries the next upstream page, the page size,
// and a binding hash of the tool and every argument that shapes the result, so a cursor from one question cannot be
// replayed against another. The hash is not a secret: everything a cursor carries is re-validated on use.
import { ErrorCode, LbError } from './errors.ts';

interface CursorBody {
  readonly v: 1;
  /** Next upstream page (1-based) or an upstream cursor string. */
  readonly p: number | string;
  /** Page size the first call used. */
  readonly s: number;
  /** Binding hash. */
  readonly b: string;
}

const MAX_CURSOR_CHARS = 1_024;

/** 64-bit FNV-1a as hex: stable, fast, not cryptographic (the binding is a consistency check, not a secret). */
export function bindingHash(value: unknown): string {
  const text = JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * prime) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

const toBase64Url = (text: string): string =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const fromBase64Url = (text: string): string => {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

export function encodeCursor(page: number | string, size: number, binding: string): string {
  return toBase64Url(JSON.stringify({ v: 1, p: page, s: size, b: binding } satisfies CursorBody));
}

const invalid = (why: string) =>
  new LbError(ErrorCode.CursorInvalid, `The cursor is not valid for this call: ${why}.`, {
    hint: 'Pass back nextCursor exactly as returned, with the same arguments as the call that returned it. Or start again without a cursor.',
  });

/** Decodes and checks a cursor against the current call's binding. */
export function decodeCursor(cursor: string, binding: string): { page: number | string; size: number } {
  if (cursor.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid('malformed');
  let body: unknown;
  try {
    body = JSON.parse(fromBase64Url(cursor));
  } catch {
    throw invalid('malformed');
  }
  if (body === null || typeof body !== 'object') throw invalid('malformed');
  const c = body as Partial<CursorBody>;
  if (c.v !== 1 || typeof c.b !== 'string' || typeof c.s !== 'number') throw invalid('malformed');
  if (c.b !== binding) throw invalid('it belongs to a different question (tool, scope or filters changed)');
  if (!Number.isInteger(c.s) || c.s < 1 || c.s > 500) throw invalid('page size out of range');
  if (typeof c.p === 'number') {
    if (!Number.isInteger(c.p) || c.p < 2 || c.p > 10_000) throw invalid('page out of range');
  } else if (typeof c.p !== 'string' || c.p.length === 0 || c.p.length > 512) {
    throw invalid('malformed');
  }
  return { page: c.p, size: c.s };
}
