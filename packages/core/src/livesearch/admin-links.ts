// SPDX-License-Identifier: Apache-2.0
// Admin deep links (ADR-0011, P7-09). A link is text we build and hand back; it is never fetched (hard rule 7). It is
// the configured Commerce admin base URL plus a fixed path of ours; an upstream id may be added only as one segment
// encoded with `encodeURIComponent`, so no value can add a host, a path step, markup or a line break. Where the
// Live Search pages live under the admin base is NOT documented publicly: the paths below are best effort and
// to-verify (docs/RESEARCH.md "Admin deep links"). Without `adminUrl` there are no links.
import { encodeSegment, parseBaseUrl } from './storefront.ts';

/** The admin pages the tools can point to. */
export type AdminPage = 'synonyms' | 'search-rules' | 'category-rules' | 'facets';

/** Path of the Live Search section under the admin base URL. To-verify. */
export const LIVE_SEARCH_SECTION = 'live_search';

/** Path of each page under the section, and whether a record can be opened by id. To-verify. */
const PAGES: Readonly<Record<AdminPage, { readonly path: string; readonly byId: boolean }>> = Object.freeze({
  synonyms: { path: 'synonyms', byId: false },
  'search-rules': { path: 'rules', byId: true },
  'category-rules': { path: 'category_rules', byId: false },
  facets: { path: 'facets', byId: true },
});

/** Validates and normalises the admin URL: the base without a trailing slash, or the problem in our words. */
export function parseAdminUrl(raw: string): { url: string } | { problem: string } {
  const parsed = parseBaseUrl(raw, 'the admin URL', 'https://shop.example.com/admin');
  if ('problem' in parsed) return parsed;
  // The path of an admin URL is plain: no Markdown or HTML punctuation, no spaces and no percent-encoded text, so a
  // link built from it cannot carry markup or hidden instructions wherever it is shown (ADR-0008).
  const { pathname } = new URL(parsed.url);
  if (!ADMIN_PATH_CHARS.test(pathname))
    return { problem: 'the admin URL path may only use letters, digits and . _ ~ - /' };
  return parsed;
}

const ADMIN_PATH_CHARS = /^[A-Za-z0-9._~/-]*$/;

/** Problems with a configured admin URL (it must already be normalised). */
export function adminUrlProblems(url: string): string[] {
  const parsed = parseAdminUrl(url);
  if ('problem' in parsed) return [parsed.problem];
  return parsed.url === url ? [] : ['the admin URL is not normalised'];
}

/** The configured URL when it passes `parseAdminUrl` unchanged; a scope that skipped validation gets no links. */
const usable = (adminUrl: string | undefined): string | undefined =>
  adminUrl !== undefined && adminUrlProblems(adminUrl).length === 0 ? adminUrl : undefined;

/** The link to a page of the Live Search section; from configuration only. */
export function adminPageLink(rawAdminUrl: string | undefined, page: AdminPage): string | undefined {
  const adminUrl = usable(rawAdminUrl);
  if (adminUrl === undefined) return undefined;
  return `${adminUrl}/${LIVE_SEARCH_SECTION}/${PAGES[page].path}`;
}

/**
 * The link to one record (a rule, a facet) by its id. The id is upstream text: it is encoded as a single path
 * segment, and no link is made for an empty, over-long, dot or non-printable id, nor for a page that has no
 * by-id address. The result may carry upstream text, so it belongs in structured content only.
 */
export function adminItemLink(
  rawAdminUrl: string | undefined,
  page: AdminPage,
  id: string | null | undefined,
): string | undefined {
  const adminUrl = usable(rawAdminUrl);
  if (adminUrl === undefined || typeof id !== 'string' || !PAGES[page].byId) return undefined;
  if (id === '' || id.length > 128 || id === '.' || id === '..' || hasControl(id)) return undefined;
  return `${adminUrl}/${LIVE_SEARCH_SECTION}/${PAGES[page].path}/edit/id/${encodeSegment(id)}`;
}

function hasControl(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0)) return true;
  }
  return false;
}

/** Our note about the links: said once per result that has any. */
export const ADMIN_LINK_NOTE =
  'Admin links are built from the configured admin URL; the page paths are best effort and may land on the Live Search section start page.';
