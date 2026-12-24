// SPDX-License-Identifier: Apache-2.0
// The documentation site (docs/dev/docs-site.md). Search is Starlight's static Pagefind index. No analytics, web fonts
// or CDNs: a page loads nothing from another origin (scripts/docs-site/check-links.ts checks it).
import { existsSync } from 'node:fs';
import starlight from '@astrojs/starlight';
import { defineConfig, passthroughImageService } from 'astro/config';
import { GUIDE_GROUPS, guideSidebar } from '../scripts/docs-site/pages.ts';

const has = (slug) => existsSync(new URL(`./src/content/docs/${slug}.md`, import.meta.url));

export default defineConfig({
  site: 'https://mhidalgo-lab.github.io',
  base: '/livesearch-bridge',
  trailingSlash: 'always',
  // Screenshots ship as they are, so the build needs no native image library.
  image: { service: passthroughImageService() },
  integrations: [
    starlight({
      title: 'livesearch-bridge',
      description:
        'Unofficial MCP server for Adobe Live Search and Catalog Service: guides, references and design documents.',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/mhidalgo-lab/livesearch-bridge' },
      ],
      components: { Banner: './src/components/Banner.astro' },
      sidebar: [
        ...guideSidebar(GUIDE_GROUPS, has),
        { label: 'Reference', items: [{ autogenerate: { directory: 'reference' } }] },
        {
          label: 'Design',
          items: [
            'design/architecture',
            'design/research',
            'design/threat-model',
            { label: 'Security inventories', items: [{ autogenerate: { directory: 'design/security' } }] },
          ],
        },
        { label: 'Decisions (ADRs)', collapsed: true, items: [{ autogenerate: { directory: 'adr' } }] },
        {
          label: 'Contributing and internals',
          collapsed: true,
          items: [{ autogenerate: { directory: 'dev' } }],
        },
      ],
    }),
  ],
});
