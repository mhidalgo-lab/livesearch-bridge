// SPDX-License-Identifier: Apache-2.0
// Admin deep links in tool output (P7-09). Page links come from configuration only, so a note may carry them; a link
// to one record carries an upstream id (encoded), so it goes in structured content only, like storefront links.
import {
  ADMIN_LINK_NOTE,
  type AdminPage,
  adminItemLink,
  adminPageLink,
} from '../../livesearch/admin-links.ts';
import type { StoreScope } from '../../livesearch/scope.ts';

const KEYS: Readonly<Record<AdminPage, string>> = {
  synonyms: 'synonyms',
  'search-rules': 'searchRules',
  'category-rules': 'categoryRules',
  facets: 'facets',
};

/** Links to the admin pages for a result: notes (ours) and the structured `links` object; empty without `adminUrl`. */
export function adminPageLinks(
  scope: StoreScope,
  pages: readonly AdminPage[],
): { readonly notes: string[]; readonly structured: Record<string, string> } {
  const adminUrl = scope.api === 'optimizer' ? undefined : scope.adminUrl;
  const structured: Record<string, string> = {};
  const notes: string[] = [];
  for (const page of pages) {
    const link = adminPageLink(adminUrl, page);
    if (link === undefined) continue;
    structured[KEYS[page]] = link;
    notes.push(`Admin page (${page.replace('-', ' ')}): ${link}`);
  }
  if (notes.length > 0) notes.push(ADMIN_LINK_NOTE);
  return { notes, structured };
}

/** A record with its admin link when it has one (structured content only: the id is upstream text). */
export function withAdminLink<T extends object>(
  scope: StoreScope,
  page: AdminPage,
  id: string | null | undefined,
  record: T,
): T & { adminUrl?: string } {
  const link = adminItemLink(scope.api === 'optimizer' ? undefined : scope.adminUrl, page, id);
  return link === undefined ? record : { ...record, adminUrl: link };
}

/** `links` for structured content, or nothing when there are none. */
export const linksField = (structured: Record<string, string>): { links?: Record<string, string> } =>
  Object.keys(structured).length === 0 ? {} : { links: structured };
