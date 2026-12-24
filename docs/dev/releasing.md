# Releasing

Releases run in the workflow the bridge servers share,
[mhidalgo-lab/bridge-release](https://github.com/mhidalgo-lab/bridge-release) (called from `.github/workflows/release.yml`,
pinned by commit; Renovate updates the pin). Nothing is published until the repository variable `LB_RELEASE_ENABLED` is
`true`.

## Flow

Changes that users would notice carry a changeset (`pnpm changeset`). Then a release takes three actions:

1. **Merge the version PR** (`chore(release): version packages`). It opens by itself while changesets wait on `main`.
2. **Approve the `release` environment** on the *Release* run that the merge started. By then the package and the image
   are built, tested and scanned.
3. **Approve the staged version on npmjs.com** with 2FA. The run waits for it, up to an hour.

The same run then creates the GitHub Release, publishes the Docker image (`X.Y.Z`, `X.Y` and `latest`; amd64 and arm64;
signed, with SBOM and provenance) and lists the version in the MCP Registry. **Verify every channel** fails the run
unless npm, the GitHub Release, the image and the MCP Registry all have the version. There is no second run and no
separate Docker step.

If a run is red, *Re-run failed jobs*, or run *Release* again on `main` (`gh workflow run release.yml`). Both are safe:
what is already published is skipped. The
[shared README](https://github.com/mhidalgo-lab/bridge-release#when-a-run-is-red) lists the cases.

**Dependency updates release themselves.** Renovate pull requests carry no changeset. Once a version is released
everywhere, the workflow compares what the package ships with its tag: the third-party `dependencies` of `apps/cli` and
of the workspace packages bundled into it, and the Docker runtime image (the last `FROM` of `docker/Dockerfile`). On a
difference it opens the version PR with a patch that lists the changes. Dev tooling, `apps/worker`, `e2e/`, the build
stage's image and transitive-only updates do not count: write a changeset by hand for one that matters.

## What this repository provides

- `pnpm version-packages`: `changeset version`, then `node scripts/release.ts sync-version`, which writes the version into
  `packages/core/src/version.ts`, `server.json`, both `plugin.json` files, the plugin's `.mcp.json` and `mcp.json`.
  `pnpm lint` checks them.
- `pnpm release:check`: what must pass before the package is packed.
- `pnpm smoke:docker --image <tag>`: the test of the built image.
- `docker/Dockerfile`: the build stage runs on the builder's platform and the last stage only copies files, so arm64
  needs no emulation.

Pull requests build the package and the image with the same shared build (`docker.yml`). They, the weekly run and a
release fail on a fixable HIGH or CRITICAL vulnerability in the image; a push to `main` only reports it. The cause is
often a new advisory for the base image and not the change itself: update the base image in its own pull request first,
to a new digest or, when the newest digest still has the finding, to a newer distroless release.

## Settings

1. npm (package `livesearch-bridge`, **Settings**):
   - **Trusted publisher**, GitHub Actions: `mhidalgo-lab`, `livesearch-bridge`, workflow filename `release.yml` (the calling
     workflow, not the shared one), environment `release`; staged publishing only.
   - **Publishing access**: require two-factor authentication and disallow tokens.
2. GitHub: environment `release` with a required reviewer, limited to `main`; the variable `LB_RELEASE_ENABLED=true`.
3. The GHCR package is public, linked to this repository, with Actions write access from it.
4. The MCP Registry needs no setup: GitHub OIDC grants the `io.github.mhidalgo-lab/*` namespace.

The `live` environment (secrets `LB_LIVE_ENVIRONMENT_ID`, `LB_LIVE_API_KEY`) waits for a dedicated demo sandbox; never
put a client's sandbox there (pending decision 1).

Before releasing, review merged contributions for private terms: CI does not run the denylist (pending decision 6).

## Checks you can run locally

```sh
pnpm release:check
pnpm smoke:docker          # builds docker/Dockerfile and tests it
```

The base images in `docker/Dockerfile` are pinned by digest (Renovate proposes new digests). To update one by hand,
read the digest with `docker buildx imagetools inspect <image>:<tag>`, change the `FROM` line and its comment, and run
`pnpm smoke:docker`.
