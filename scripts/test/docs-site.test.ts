// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkSite } from '../docs-site/check-links.ts';
import { type PageContext, toPage } from '../docs-site/markdown.ts';
import { GUIDE_GROUPS, guideSidebar, siteRoutes, ungroupedGuides } from '../docs-site/pages.ts';

let root: string;
const write = (path: string, text = '# T\n') => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lb-docs-site-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('docs site pages', () => {
  it('publishes the documentation folders and leaves out tasks, decisions and the release runbook', () => {
    for (const f of [
      'guide/a.md',
      'adr/README.md',
      'security/README.md',
      'dev/releasing.md',
      'dev/testing.md',
      'tasks/README.md',
      'pending-decisions/x.md',
      'reference/api.json',
    ])
      write(`docs/${f}`);
    const routes = siteRoutes(join(root, 'docs'));
    expect(routes.get('guide/a.md')).toBe('guide/a');
    expect(routes.get('adr/README.md')).toBe('adr/index');
    expect(routes.get('security/README.md')).toBe('design/security/index');
    expect(routes.get('dev/testing.md')).toBe('dev/testing');
    for (const f of ['dev/releasing.md', 'tasks/README.md', 'pending-decisions/x.md', 'reference/api.json'])
      expect(routes.has(f)).toBe(false);
  });

  it('lists only the guides that exist, and reports a guide in no group', () => {
    const sidebar = guideSidebar(GUIDE_GROUPS, (s) => s === 'guide/oauth' || s === 'guide/writes');
    expect(sidebar).toEqual([
      { label: 'OAuth and phones', items: ['guide/oauth'] },
      { label: 'More guides', items: ['guide/writes'] },
    ]);
    expect(ungroupedGuides(['guide/oauth.md', 'guide/new.md', 'dev/x.md'])).toEqual(['guide/new.md']);
  });
});

describe('docs site Markdown', () => {
  const page = (source: string, raw: string) => {
    const docsRoot = join(root, 'docs');
    const ctx: PageContext = { repoRoot: root, docsRoot, routes: siteRoutes(docsRoot) };
    return toPage(source, raw, ctx);
  };
  beforeEach(() => {
    write('docs/guide/a.md');
    write('docs/guide/img/x.png');
    write('docs/adr/README.md');
    write('docs/tasks/README.md');
    write('SECURITY.md');
  });

  it('moves the title to the front matter and rewrites links to pages, images and repository files', () => {
    const { page: out, errors } = page(
      'guide/b.md',
      [
        '# The `b` page',
        '',
        '[a](a.md#part) [`adr`](../adr/README.md) [dir](../adr) [own](#here) ![x](img/x.png)',
        '[tasks](../tasks/README.md) [sec](../../SECURITY.md) [web](https://example.com/x.md)',
      ].join('\n'),
    );
    expect(errors).toEqual([]);
    expect(out).toContain('title: "The b page"');
    expect(out).toContain('/edit/main/docs/guide/b.md"');
    expect(out).not.toContain('# The');
    expect(out).toContain('[a](/livesearch-bridge/guide/a/#part)');
    expect(out).toContain('[`adr`](/livesearch-bridge/adr/)');
    expect(out).toContain('[dir](/livesearch-bridge/adr/)');
    expect(out).toContain('[own](#here) ![x](img/x.png)');
    expect(out).toContain(
      '(https://github.com/mhidalgo-lab/livesearch-bridge/blob/main/docs/tasks/README.md)',
    );
    expect(out).toContain('(https://github.com/mhidalgo-lab/livesearch-bridge/blob/main/SECURITY.md)');
    expect(out).toContain('[web](https://example.com/x.md)');
  });

  it('leaves code alone, inline and fenced', () => {
    const raw = '# T\n\n`[x](gone.md)`\n\n````md\n```\n[x](gone.md)\n```\n[y](gone.md)\n````\n';
    const { page: out, errors } = page('guide/b.md', raw);
    expect(errors).toEqual([]);
    expect(out.match(/\(gone\.md\)/g)).toHaveLength(3);
  });

  it('reports a missing file, a link out of the repository and a page without a title', () => {
    expect(page('guide/b.md', '# T\n[x](gone.md)').errors).toEqual(['docs/guide/b.md: broken link: gone.md']);
    expect(page('guide/b.md', '# T\n[x](../../../etc/x)').errors[0]).toMatch(/leaves the repository/);
    expect(page('guide/b.md', 'text').errors[0]).toMatch(/no top-level heading/);
  });
});

describe('docs site link check', () => {
  it('accepts a good site', () => {
    write('index.html', '<a href="a/#one">a</a><a href="https://example.com/">x</a>');
    write('a/index.html', '<h2 id="one"></h2><a href="/base/">home</a><img src="/base/x.png" alt="">');
    write('x.png');
    expect(checkSite(root, '/base')).toEqual({ pages: 2, links: 3, problems: [] });
  });

  it('reports broken links, missing anchors, links outside the base and third-party loads', () => {
    write(
      'index.html',
      '<a href="gone/">1</a><a href="a/#two">2</a><a href="/a/">3</a><img src="https://cdn.example/x.png">' +
        '<link rel="stylesheet" href="//cdn.example/x.css"><link rel="canonical" href="https://example.com/">',
    );
    write('a/index.html', '<h2 id="one"></h2>');
    write('s.css', '@font-face{src:url("https://fonts.example/f.woff2")}');
    const { problems } = checkSite(root, '/base');
    expect(problems.sort()).toEqual(
      [
        'index.html: broken link gone/',
        'index.html: missing anchor a/#two',
        'index.html: broken link /a/',
        'index.html: loads https://cdn.example/x.png',
        'index.html: loads //cdn.example/x.css',
        's.css: loads https://fonts.example/f.woff2',
      ].sort(),
    );
  });
});
