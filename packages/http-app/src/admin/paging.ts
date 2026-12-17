// SPDX-License-Identifier: Apache-2.0
// Keyset paging of the admin API lists. A cursor is opaque to clients: base64url of `a:<key>` (the page after that key)
// or `b:<key>` (the page before it), where the key is the unique, indexed key of the list's order. A cursor that does not
// decode is a 400. Listing without `limit` and `cursor` keeps the old full list (compatible); the panel always pages.
import { type KeysetPage, PAGE_DEFAULT, PAGE_MAX, type PageResult } from '@livesearch-bridge/storage';
import { z } from 'zod';
import { invalid } from './errors.ts';

export interface PageQuery {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

/** Query fields of a paged list. */
export const pageQueryFields = {
  limit: z
    .string()
    .regex(/^\d{1,3}$/, 'must be a whole number')
    .transform(Number)
    .optional()
    .describe(
      `Page size, 1 to ${PAGE_MAX}. Giving \`limit\` or \`cursor\` returns a page; neither returns every row.`,
    ),
  cursor: z.string().max(120).optional().describe('Opaque; pass `next` or `prev` of a previous page.'),
};

/** The shape of a page: `next` and `prev` are cursors, null at the ends. */
export const pageLinks = {
  next: z.string().nullable().describe('Pass as `cursor` to read the next page; null on the last page.'),
  prev: z.string().nullable().describe('Pass as `cursor` to read the previous page; null on the first page.'),
};

const KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
/** The key of the users list: `{createdAt}:{id}` (users are ordered by creation time, then id). */
export const USER_CURSOR_KEY = /^\d{1,16}:[A-Za-z0-9_.-]{1,64}$/;

/** The key of the OAuth clients list: the client id (a client metadata document URL, or `lbc_…`). */
export const CLIENT_CURSOR_KEY = /^[\x21-\x7e]{1,512}$/;

export const encodeCursor = (direction: 'a' | 'b', key: string): string =>
  btoa(`${direction}:${key}`).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

function decodeCursor(cursor: string, keyPattern: RegExp = KEY): { direction: 'a' | 'b'; key: string } {
  const bad = invalid('The cursor is not valid.');
  // Each list's query schema bounds its cursor (120 characters; 800 for OAuth clients, whose key is a URL).
  if (!/^[A-Za-z0-9_-]{1,800}$/.test(cursor)) throw bad;
  let text: string;
  try {
    text = atob(cursor.replaceAll('-', '+').replaceAll('_', '/'));
  } catch {
    throw bad;
  }
  const direction = text[0];
  const key = text.slice(2);
  if ((direction !== 'a' && direction !== 'b') || text[1] !== ':' || !keyPattern.test(key)) throw bad;
  return { direction, key };
}

export const isPaged = (q: PageQuery): boolean => q.limit !== undefined || q.cursor !== undefined;

/** The storage page for a query (limit clamped to 1..200). */
export function pageArgs(q: PageQuery, keyPattern: RegExp = KEY): KeysetPage {
  const limit = Math.min(PAGE_MAX, Math.max(1, q.limit ?? PAGE_DEFAULT));
  if (q.cursor === undefined) return { limit };
  const { direction, key } = decodeCursor(q.cursor, keyPattern);
  return direction === 'a' ? { limit, after: key } : { limit, before: key };
}

/** `{ items, next, prev }` from a storage page. */
export function pageEnvelope<T, V>(
  result: PageResult<T>,
  q: PageQuery,
  keyOf: (row: T) => string,
  view: (row: T) => V,
  keyPattern: RegExp = KEY,
): { items: V[]; next: string | null; prev: string | null } {
  const first = result.items[0];
  const last = result.items[result.items.length - 1];
  const backwards = q.cursor !== undefined && decodeCursor(q.cursor, keyPattern).direction === 'b';
  const hasCursor = q.cursor !== undefined;
  const next = last === undefined ? null : backwards || result.more ? encodeCursor('a', keyOf(last)) : null;
  const prev =
    first === undefined
      ? null
      : backwards
        ? result.more
          ? encodeCursor('b', keyOf(first))
          : null
        : hasCursor
          ? encodeCursor('b', keyOf(first))
          : null;
  return { items: result.items.map(view), next, prev };
}
