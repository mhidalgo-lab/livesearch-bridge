# Releasing

Releases are automated by `.github/workflows/release.yml` and **off** until the repository variable
`LB_RELEASE_ENABLED` is `true`.

## Flow

1. Changes that users would notice carry a changeset (`pnpm changeset`).
2. On `main`, `plan` sees pending changesets and opens a "version packages" PR (`changeset version`, then
   `node scripts/release.ts sync-version`, which writes the version into `packages/core/src/version.ts`,
   `server.json`, both `plugin.json` files and both `.mcp.json` files).
   Renovate's pull requests carry no changeset. So when the version is already released (on npm, in a GitHub
   Release and in the MCP Registry), `plan` also compares what the package ships with the tag `v<version>`, read
   from the local git history (`git show`; both jobs check out the full history with its tags). What ships means:
   - the third-party `dependencies` of `apps/cli`;
   - those of the workspace packages tsdown bundles into it (`BUNDLED_PACKAGES` in `scripts/release-deps.ts`, kept in
     step with `apps/cli/tsdown.config.ts` by a test);
   - the runtime base image (the last `FROM` of `docker/Dockerfile`).

   If any of these differs, the mode is `version` and a notice names the changes. The version job then runs
   `node scripts/release.ts dependency-changeset`, which writes `.changeset/dependency-updates.md` (a patch of
   `livesearch-bridge` listing the changes) before `pnpm version-packages`. The file is consumed in the same run and
   never lands on `main`.

   These do not count: dev tooling, `apps/worker` (not published), the build stage image, and transitive-only
   updates. Those still need a changeset by hand when users would notice them. Nothing publishes on its own: the
   version PR still has to be merged, and the release still needs its approvals.
3. Merging that PR makes the version unpublished: `plan` says `publish`. `build` runs every check, packs the CLI and
   records checksums. `publish` (environment `release`, needs approval) verifies the checksums, attests provenance
   and **stages** the tarball on npm with provenance (npm trusted publishing). A maintainer approves it on npmjs.com
   with 2FA.
4. Run the workflow again (Actions → Release → Run workflow, or rerun the last run). `plan` says `publish` until
   the version is on npm, in a GitHub Release and in the MCP Registry, and every step skips what is already done.
   This run attaches npm's own tarball (checked against its integrity) to the GitHub Release, and `registry`
   publishes `server.json` to the MCP Registry, signed in with GitHub OIDC. If a step fails, run it again the same
   way.
5. The `image` job (after `publish`, same environment) needs the version live on npm: it waits a few minutes and
   then **fails** (visibly) when npm does not serve it yet, e.g. a staged version awaiting approval; approve it on
   npmjs.com and re-run the job. It builds
   `docker/Dockerfile` for linux/amd64 and linux/arm64, pushes `ghcr.io/mhidalgo-lab/livesearch-bridge` with an
   SBOM and max-mode provenance, signs the digest with cosign (keyless, GitHub OIDC) and attests it. Tags come from
   `scripts/docker-tags.ts` from `npm view livesearch-bridge versions --json`: `X.Y.Z` always, `X.Y` and `latest` only
   when no higher version is published on npm (git tags are not consulted), so an old line's patch never moves them
   backwards; prereleases get their exact tag only. Rerunning is safe: the same tags are
   pushed again, from a fresh build, so they may move to a new digest (each digest is signed and attested). The job
   can reach only the hosts in its harden-runner allowlist; a new source in the Dockerfile goes there and in the
   `docker` job of `ci.yml`. See `docs/guide/docker.md` for how users verify it.

Approving the staged version while the first run is still going is fine: `image` picks it up, but the GitHub
Release and the MCP Registry listing were skipped earlier in that run, so step 4 is still needed (rerunning
`publish` also reruns `registry` and `image`).

## One-time setup

- npm: create the package, configure trusted publishing for this repository and `release.yml`, require 2FA.
- GitHub: environment `release` (required reviewers), then the variable `LB_RELEASE_ENABLED=true` (only after the
  spike: pending decision 3). The `live` environment (secrets `LB_LIVE_ENVIRONMENT_ID`, `LB_LIVE_API_KEY`) waits for a
  dedicated demo sandbox; never put a client's sandbox there (pending decision 1).
- GHCR: after the first push, make the package public (Packages → livesearch-bridge → Package settings) and link it
  to the repository so `GITHUB_TOKEN` keeps write access.
- Before releasing, review merged contributions for private terms: CI does not run the denylist (pending decision 6).

## Checks you can run locally

```sh
node scripts/release.ts sync-version --check
GH_TOKEN=$(gh auth token) node scripts/release.ts plan   # without a token GitHub may rate-limit the check
node scripts/release.ts dependency-changeset   # writes the changeset if shipped deps changed (needs the tags: git fetch --tags)
pnpm build && pnpm check:package && pnpm smoke:stdio
docker build -f docker/Dockerfile -t livesearch-bridge . && docker run --rm --read-only livesearch-bridge version
echo -e 'v0.2.0\nv0.3.0' | node scripts/docker-tags.ts 0.2.1   # the tags a release would get
```
