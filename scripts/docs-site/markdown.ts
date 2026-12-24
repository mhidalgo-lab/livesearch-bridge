// SPDX-License-Identifier: Apache-2.0
// Turns a file of docs/ into a page of the site: front matter from the first heading, relative links rewritten.
import { existsSync, statSync } from 'node:fs';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { BASE, REPO_URL } from './pages.ts';

export interface PageContext {
  readonly repoRoot: string;
  readonly docsRoot: string;
  readonly routes: ReadonlyMap<string, string>;
}

const IMAGE = /\.(png|jpe?g|gif|svg|webp)$/i;

/**
 * Where a link of `source` goes on the site: a page's route, or the file on GitHub when it is not a page. Throws when
 * the target does not exist, which makes the sync the broken-link check of the sources.
 */
export function rewriteHref(href: string, source: string, ctx: PageContext): string {
  if (/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(href)) return href;
  const at = href.indexOf('#');
  const path = at === -1 ? href : href.slice(0, at);
  const hash = at === -1 ? '' : href.slice(at);
  const target = resolve(ctx.docsRoot, dirname(source), decodeURI(path));
  const inRepo = relative(ctx.repoRoot, target).split(sep).join('/');
  if (inRepo.startsWith('..')) throw new Error(`link leaves the repository: ${href}`);
  if (!existsSync(target)) throw new Error(`broken link: ${href}`);
  const inDocs = relative(ctx.docsRoot, target).split(sep).join('/');
  // Images are copied next to the pages, with the same relative path.
  if (!inDocs.startsWith('..') && IMAGE.test(inDocs)) return href;
  const route = ctx.routes.get(inDocs) ?? ctx.routes.get(posix.join(inDocs, 'README.md'));
  if (route !== undefined) return `${BASE}/${route.replace(/(^|\/)index$/, '')}/${hash}`.replace('//', '/');
  return `${REPO_URL}/${statSync(target).isDirectory() ? 'tree' : 'blob'}/main/${inRepo}${hash}`;
}

/** Applies `fn` to the text outside fenced blocks and inline code. */
function outsideCode(markdown: string, fn: (text: string) => string): string {
  let fence: string | undefined;
  return markdown
    .split('\n')
    .map((line) => {
      const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence !== undefined) {
        if (mark?.startsWith(fence) && line.trim() === mark) fence = undefined;
        return line;
      }
      if (mark !== undefined) {
        fence = mark;
        return line;
      }
      // A link's text may hold inline code (`[`x`](y)`), so code spans are masked and put back, not split on.
      const spans: string[] = [];
      const masked = line.replace(/(`+)(?!`)(.*?[^`])\1(?!`)/g, (m) => `\u0000${spans.push(m) - 1}\u0000`);
      return fn(masked).replace(/\0(\d+)\0/g, (_m, i: string) => spans[Number(i)] ?? '');
    })
    .join('\n');
}

export function toPage(source: string, raw: string, ctx: PageContext): { page: string; errors: string[] } {
  const errors: string[] = [];
  const link = (href: string): string => {
    try {
      return rewriteHref(href, source, ctx);
    } catch (err) {
      errors.push(`docs/${source}: ${(err as Error).message}`);
      return href;
    }
  };
  const lines = raw.split('\n');
  const h1 = lines.findIndex((l) => l.startsWith('# '));
  if (h1 === -1) return { page: '', errors: [`docs/${source}: no top-level heading`] };
  const title = (lines[h1] as string).slice(2).replace(/[`\\]/g, '').trim();
  lines.splice(h1, 1);
  const body = outsideCode(lines.join('\n'), (text) =>
    text
      .replace(
        /(\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
        (_m, a: string, h: string, z: string) => a + link(h) + z,
      )
      .replace(/^(\[[^\]]+\]:\s+)(\S+)/, (_m, a: string, h: string) => a + link(h)),
  );
  const front = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `editUrl: ${JSON.stringify(`${REPO_URL}/edit/main/docs/${source}`)}`,
    '---',
  ];
  return { page: `${front.join('\n')}\n\n${body.trimStart()}`, errors };
}
