// SPDX-License-Identifier: Apache-2.0
// Writes the pages of the documentation site from docs/ (into site/src/content/docs, gitignored). Fails on a relative
// link whose target does not exist and on a guide that no sidebar group lists.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT } from '../files.ts';
import { toPage } from './markdown.ts';
import { siteRoutes, ungroupedGuides } from './pages.ts';

const docsRoot = join(ROOT, 'docs');
const out = join(ROOT, 'site', 'src', 'content', 'docs');

/** False when something is wrong; the problems are on stderr. */
export function syncDocs(): boolean {
  const routes = siteRoutes(docsRoot);
  const errors = ungroupedGuides(routes.keys()).map(
    (s) => `docs/${s}: in no sidebar group (GUIDE_GROUPS in scripts/docs-site/pages.ts)`,
  );

  for (const entry of readdirSync(out)) {
    if (entry !== 'index.mdx') rmSync(join(out, entry), { recursive: true });
  }
  for (const [source, route] of routes) {
    const { page, errors: found } = toPage(source, readFileSync(join(docsRoot, source), 'utf8'), {
      repoRoot: ROOT,
      docsRoot,
      routes,
    });
    errors.push(...found);
    const target = join(out, `${route}.md`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, page);
  }
  cpSync(join(docsRoot, 'guide', 'img'), join(out, 'guide', 'img'), { recursive: true });

  for (const e of errors) console.error(e);
  if (errors.length > 0) return false;
  console.log(`docs site: ${routes.size} pages from docs/`);
  return true;
}
