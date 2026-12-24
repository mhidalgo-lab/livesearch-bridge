// SPDX-License-Identifier: Apache-2.0
// Storefront deep links (P2-09). A link is text we build and hand back; it is never fetched (hard rule 7). It comes
// from the configured base URL plus values that are encoded segment by segment, so no value can add a host, a
// scheme, markup or a line break. An upstream URL is used only when its origin is the configured origin.
import { wellFormed } from '../output/text.ts';
import type { ProductSearchItem } from './documents.ts';

export interface Storefront {
  /** Absolute base URL without a trailing slash, no credentials, query or fragment. */
  readonly url: string;
  /** Path patterns relative to `url`. `{url_key}` and `{sku}`; `{phrase}`; `{category_path}`. */
  readonly productPath?: string;
  readonly searchPath?: string;
  readonly categoryPath?: string;
}

/** Defaults of a standard commerce storefront (Luma-style URLs); every one is configurable per scope. */
export const DEFAULT_PRODUCT_PATH = '{url_key}.html';
export const DEFAULT_SEARCH_PATH = 'catalogsearch/result/?q={phrase}';
export const DEFAULT_CATEGORY_PATH = '{category_path}.html';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_URL = 200;
const PATTERN_CHARS = /^[A-Za-z0-9._~\-/?=&%{}]{1,200}$/;
const PLACEHOLDER = /\{([a-z_]+)\}/g;

/** Whitespace, control characters (including DEL) and backslashes: never allowed in a URL we hand out. */
function hasUnsafeChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || ch === '\\' || /\s/.test(ch)) return true;
  }
  return false;
}

/**
 * Validates and normalises a base URL we build links from (the storefront's, the Commerce admin's): the base without
 * a trailing slash, or the problem in our words. `label` names it in messages ("the storefront URL").
 */
export function parseBaseUrl(
  raw: string,
  label: string,
  example: string,
): { url: string } | { problem: string } {
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_URL)
    return { problem: `${label} must be 1-${MAX_URL} characters` };
  if (hasUnsafeChar(text))
    return { problem: `${label} must not contain spaces, control characters or backslashes` };
  if (text.includes('?') || text.includes('#'))
    return { problem: `${label} must not have a query or fragment` };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { problem: `${label} must be an absolute URL such as ${example}` };
  }
  if (u.username !== '' || u.password !== '' || /^[a-z]+:\/\/[^/]*@/i.test(text))
    return { problem: `${label} must not contain credentials` };
  if (u.protocol === 'http:') {
    if (!LOOPBACK.has(u.hostname))
      return { problem: `${label} must use https (http is allowed for loopback only)` };
  } else if (u.protocol !== 'https:') return { problem: `${label} must use https` };
  return { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}` };
}

/** Validates and normalises `storefront_url`: the base without a trailing slash, or the problem in our words. */
export function parseStorefrontUrl(raw: string): { url: string } | { problem: string } {
  return parseBaseUrl(raw, 'the storefront URL', 'https://shop.example.com');
}

type PatternKind = 'product' | 'search' | 'category';
const REQUIRED: Record<PatternKind, readonly string[]> = {
  product: ['url_key', 'sku'],
  search: ['phrase'],
  category: ['category_path'],
};

/** Problems with a path pattern: relative, a safe character set, known placeholders, the placeholder it needs. */
export function patternProblem(kind: PatternKind, pattern: string): string | undefined {
  const name = `${kind} path`;
  if (!PATTERN_CHARS.test(pattern))
    return `the ${name} must be 1-200 characters of letters, digits and . _ ~ - / ? = & % { }`;
  // `%2e` is a dot to a URL parser, so an encoded dot segment climbs like a plain one.
  if (pattern.startsWith('/') || pattern.includes('//') || /\.\.|%2e/i.test(pattern))
    return `the ${name} must be relative to the storefront URL (no leading /, no // and no ..)`;
  if (pattern.includes('#')) return `the ${name} must not have a fragment`;
  const found = [...pattern.matchAll(PLACEHOLDER)].map((m) => m[1] as string);
  const allowed = [...REQUIRED[kind]];
  if (found.some((f) => !allowed.includes(f)) || pattern.replace(PLACEHOLDER, '').match(/[{}]/))
    return `the ${name} may only use ${allowed.map((a) => `{${a}}`).join(' and ')}`;
  if (!found.some((f) => allowed.includes(f)))
    return `the ${name} must contain ${allowed.map((a) => `{${a}}`).join(' or ')}`;
  return undefined;
}

export function storefrontProblems(sf: Storefront): string[] {
  const problems: string[] = [];
  const parsed = parseStorefrontUrl(sf.url);
  if ('problem' in parsed) problems.push(parsed.problem);
  else if (parsed.url !== sf.url) problems.push('the storefront URL is not normalised');
  for (const [kind, value] of [
    ['product', sf.productPath],
    ['search', sf.searchPath],
    ['category', sf.categoryPath],
  ] as const) {
    if (value === undefined) continue;
    const p = patternProblem(kind, value);
    if (p !== undefined) problems.push(p);
  }
  return problems;
}

const percent = (c: string): string => `%${c.charCodeAt(0).toString(16).toUpperCase()}`;

/** `encodeURIComponent`, plus the characters it leaves that end or break a Markdown link: ' ( ) * ! */
export function encodeSegment(value: string): string {
  return encodeURIComponent(wellFormed(value)).replace(/['()*!]/g, percent);
}

/** One path segment run: encoded per segment, never a dot segment. Undefined when it cannot be made safe. */
function encodePath(value: string): string | undefined {
  if (value === '' || value.length > 512) return undefined;
  const segments = value.split('/').filter((s) => s !== '');
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return undefined;
  return segments.map(encodeSegment).join('/');
}

function fill(
  sf: Storefront,
  pattern: string,
  values: Record<string, string | undefined>,
): string | undefined {
  let missing = false;
  const path = pattern.replace(PLACEHOLDER, (_, key: string) => {
    const v = values[key];
    if (v === undefined) missing = true;
    return v ?? '';
  });
  return missing ? undefined : `${sf.url}/${path}`;
}

/** The search results page for a phrase, from caller input and configuration only. */
export function searchLink(sf: Storefront | undefined, phrase: string): string | undefined {
  if (sf === undefined || phrase.trim() === '') return undefined;
  return fill(sf, sf.searchPath ?? DEFAULT_SEARCH_PATH, { phrase: encodeSegment(phrase.trim()) });
}

/** The category page for a category URL path. The path may be upstream text: encoded per segment. */
export function categoryLink(
  sf: Storefront | undefined,
  categoryPath: string | undefined,
): string | undefined {
  if (sf === undefined || categoryPath === undefined) return undefined;
  return fill(sf, sf.categoryPath ?? DEFAULT_CATEGORY_PATH, { category_path: encodePath(categoryPath) });
}

/** An upstream URL, only when it points at the configured origin; re-serialised so it is normalised and encoded. */
function sameOrigin(sf: Storefront, raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string' || raw === '' || raw.length > 2048 || hasUnsafeChar(raw)) return undefined;
  try {
    const base = new URL(sf.url);
    const u = new URL(raw, `${base.origin}/`);
    if (u.origin !== base.origin || u.username !== '' || u.password !== '') return undefined;
    // Under the configured base path too, when the storefront lives below the origin's root.
    const prefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
    if (prefix !== '/' && !`${u.pathname}/`.startsWith(prefix)) return undefined;
    u.hash = '';
    u.search = '';
    // The URL parser leaves some punctuation as it is; none of it may end or break a Markdown link.
    return u.href.replace(/[^A-Za-z0-9\-._~/%@:+,;=&$]/g, percent);
  } catch {
    return undefined;
  }
}

/**
 * A product page link: the upstream URL when it is on the configured origin, otherwise built from the URL key (or
 * the SKU, when the pattern uses it). Everything here may be upstream text, so it belongs in structured content only.
 */
export function productLink(
  sf: Storefront | undefined,
  item: {
    url?: string | null | undefined;
    urlKey?: string | null | undefined;
    sku?: string | null | undefined;
  },
): string | undefined {
  if (sf === undefined) return undefined;
  const upstream = sameOrigin(sf, item.url);
  if (upstream !== undefined) return upstream;
  const key = typeof item.urlKey === 'string' ? encodePath(item.urlKey) : undefined;
  const sku =
    typeof item.sku === 'string' && item.sku !== '' && item.sku !== '.' && item.sku !== '..'
      ? encodeSegment(item.sku)
      : undefined;
  return fill(sf, sf.productPath ?? DEFAULT_PRODUCT_PATH, { url_key: key, sku });
}

/** The link for a search item (Catalog Service view or storefront search product). */
export function itemLink(sf: Storefront | undefined, item: ProductSearchItem | null): string | undefined {
  if (sf === undefined || item === null) return undefined;
  const view = item.productView ?? undefined;
  const product = item.product ?? undefined;
  return productLink(sf, {
    url: view?.url ?? product?.canonical_url,
    urlKey: view?.urlKey,
    sku: view?.sku ?? product?.sku,
  });
}
