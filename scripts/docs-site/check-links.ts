// SPDX-License-Identifier: Apache-2.0
// Checks the built documentation site (site/dist): every internal link, image and #anchor resolves, and no page loads
// anything from another origin. External links are not fetched.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../files.ts';
import { BASE } from './pages.ts';

const decode = (s: string) => s.replaceAll('&#38;', '&').replaceAll('&amp;', '&');
const LOADS = /<(?:script|img|iframe|source|video|audio|embed)\b[^>]*?\s(?:src|srcset)="([^"]*)"/gi;

/** Problems in the pages under `dist`, one line each. */
export function checkSite(dist: string, base: string): { pages: number; links: number; problems: string[] } {
  const files = readdirSync(dist, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(html|css)$/.test(f))
    .map((f) => join(dist, f));
  const text = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]));
  const ids = new Map<string, Set<string>>();
  const idsOf = (file: string) => {
    let set = ids.get(file);
    if (set === undefined) {
      const html = text.get(file) ?? '';
      set = new Set([...html.matchAll(/\sid="([^"]*)"/g)].map((m) => decode(m[1] ?? '')));
      ids.set(file, set);
    }
    return set;
  };
  const fileFor = (pathname: string): string | undefined => {
    if (!pathname.startsWith(`${base}/`)) return undefined;
    const rel = decodeURIComponent(pathname.slice(base.length + 1));
    return [join(dist, rel), join(dist, rel, 'index.html')].find(
      (c) => existsSync(c) && statSync(c).isFile(),
    );
  };

  const problems: string[] = [];
  let pages = 0;
  let links = 0;
  for (const [file, content] of text) {
    const page = relative(dist, file).split(sep).join('/');
    const external = (url: string) => {
      if (/^\s*(https?:)?\/\//i.test(url)) problems.push(`${page}: loads ${url.slice(0, 120)}`);
    };
    for (const m of content.matchAll(/url\(\s*['"]?([^'")]+)|@import\s+['"]([^'"]+)/gi))
      external(m[1] ?? m[2] ?? '');
    if (!file.endsWith('.html')) continue;
    pages++;
    for (const m of content.matchAll(LOADS)) external(decode(m[1] ?? ''));
    for (const m of content.matchAll(/<link\b[^>]*>/gi)) {
      if (/\srel="(canonical|alternate|sitemap)"/i.test(m[0])) continue;
      external(decode(/\shref="([^"]*)"/i.exec(m[0])?.[1] ?? ''));
    }

    const here = `https://site.invalid${base}/${page.replace(/(^|\/)index\.html$/, '$1')}`;
    for (const m of content.matchAll(/\s(href|src|srcset)="([^"]*)"/g)) {
      const raw = decode(m[2] ?? '');
      const refs = m[1] === 'srcset' ? raw.split(',').map((s) => s.trim().split(/\s+/)[0] ?? '') : [raw];
      for (const ref of refs) {
        if (ref === '' || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) continue;
        links++;
        const url = new URL(ref, here);
        const target = fileFor(url.pathname);
        if (target === undefined) problems.push(`${page}: broken link ${ref}`);
        else if (url.hash.length > 1 && target.endsWith('.html')) {
          if (!idsOf(target).has(decodeURIComponent(url.hash.slice(1)))) {
            problems.push(`${page}: missing anchor ${ref}`);
          }
        }
      }
    }
  }
  return { pages, links, problems };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dist = join(ROOT, 'site', 'dist');
  if (!existsSync(join(dist, 'index.html'))) {
    console.error('site/dist is missing: run pnpm docs:build first');
    process.exitCode = 1;
  } else {
    const { pages, links, problems } = checkSite(dist, BASE);
    for (const p of problems) console.error(p);
    if (problems.length > 0) process.exitCode = 1;
    else
      console.log(`docs site: ${pages} pages, ${links} internal references, nothing loaded from elsewhere`);
  }
}
