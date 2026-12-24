# Documentation site

<https://mhidalgo-lab.github.io/livesearch-bridge/> is built from the Markdown in `docs/` with
[Astro Starlight](https://starlight.astro.build/). `docs/` stays the only source: `pnpm docs:build` copies the pages into
`site/src/content/docs` (gitignored), and only the home page, `site/src/content/docs/index.mdx`, is written there by hand.

```sh
pnpm docs:dev      # local preview; run it again after editing docs/
pnpm docs:check    # what CI runs: build, then check every link and anchor
```

## What is on it

| Source | Route |
|---|---|
| `docs/guide/`, `docs/reference/`, `docs/adr/`, `docs/dev/` | the same path |
| `docs/ARCHITECTURE.md`, `docs/RESEARCH.md`, `docs/THREAT_MODEL.md` | `design/architecture`, `design/research`, `design/threat-model` |
| `docs/security/` | `design/security/` |

Tasks, pending decisions, the roadmap and the release runbook are not on the site; links to them, and to any other file of
the repository, go to GitHub.

## Adding a page

Give the file one `# Title` and link to other files with relative paths, as they work on GitHub. A new guide also needs a
place in the sidebar: add it to `GUIDE_GROUPS` in `scripts/docs-site/pages.ts`. The other sections list their files by
themselves.

The build fails on a relative link to a missing file and on a guide in no group. The check fails on a broken link or anchor
in the built pages, and on anything a page would load from another origin (images, scripts, fonts): use a local image or a
text link. External links are not fetched.

## Publishing

`.github/workflows/docs-site.yml` builds and checks the site on every pull request, and deploys it to GitHub Pages from
`main` only. The pages describe `main`, which can be ahead of the last release; a banner on every page says so. GitHub
Pages must be enabled once with *GitHub Actions* as its source (repository settings, Pages).

The site's packages are development dependencies of the private workspace package `site`. They are not in the npm
package, its SBOM or the Docker image, and updating them does not open a version PR ([testing](testing.md) covers the
rest of CI).
