// SPDX-License-Identifier: Apache-2.0
// Which files of docs/ are on the documentation site, at which route, and how the guides are grouped in the sidebar.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const BASE = '/livesearch-bridge';
export const REPO_URL = 'https://github.com/mhidalgo-lab/livesearch-bridge';

/** Sidebar groups of docs/guide, in order. A listed guide that does not exist is left out of the sidebar. */
export const GUIDE_GROUPS: readonly (readonly [label: string, slugs: readonly string[]])[] = [
  ['Get started', ['quickstart-local', 'clients', 'configuration', 'troubleshooting']],
  ['Run a server', ['self-hosting', 'docker', 'cloudflare', 'admin']],
  ['Access and security', ['security-basics', 'access-model', 'identity-providers', 'verify-release']],
  ['OAuth and phones', ['oauth', 'oauth-phone']],
  [
    'Features',
    ['admin-tools', 'monitors', 'tasks', 'apps', 'telemetry', 'claude-code-plugin', 'registry-listing'],
  ],
  ['More guides', ['upgrading', 'versioning', 'writes', 'benchmarks']],
];

export interface SidebarGroup {
  label: string;
  items: string[];
}

export function guideSidebar(groups: typeof GUIDE_GROUPS, exists: (slug: string) => boolean): SidebarGroup[] {
  return groups
    .map(([label, slugs]) => ({ label, items: slugs.map((s) => `guide/${s}`).filter(exists) }))
    .filter((g) => g.items.length > 0);
}

const FIXED: Readonly<Record<string, string>> = {
  'ARCHITECTURE.md': 'design/architecture',
  'RESEARCH.md': 'design/research',
  'THREAT_MODEL.md': 'design/threat-model',
};
/** Directories published whole; a README becomes the directory's index page. */
const DIRS: Readonly<Record<string, string>> = {
  guide: 'guide',
  reference: 'reference',
  security: 'design/security',
  adr: 'adr',
  dev: 'dev',
};
/** For maintainers with release rights only. */
const EXCLUDED: ReadonlySet<string> = new Set(['dev/releasing.md']);

/** Source path (relative to docs/) to route (no base, no slashes around it; `x/index` for an index page). */
export function siteRoutes(docsRoot: string): Map<string, string> {
  const routes = new Map(Object.entries(FIXED));
  for (const [dir, route] of Object.entries(DIRS)) {
    if (!existsSync(join(docsRoot, dir))) continue;
    for (const file of readdirSync(join(docsRoot, dir)).sort()) {
      const source = `${dir}/${file}`;
      if (!file.endsWith('.md') || EXCLUDED.has(source)) continue;
      routes.set(source, `${route}/${file === 'README.md' ? 'index' : file.slice(0, -3)}`);
    }
  }
  return routes;
}

/** Guides that no sidebar group lists: they would be reachable by search only. */
export function ungroupedGuides(sources: Iterable<string>): string[] {
  const listed = new Set(GUIDE_GROUPS.flatMap(([, slugs]) => slugs.map((s) => `guide/${s}.md`)));
  return [...sources].filter((s) => s.startsWith('guide/') && !listed.has(s));
}
