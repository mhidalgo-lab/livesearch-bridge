# Releasing

Releases are automated by `.github/workflows/release.yml` and **off** until the repository variable
`LB_RELEASE_ENABLED` is `true`.

## Flow

1. Changes that users would notice carry a changeset (`pnpm changeset`).
2. On `main`, `plan` sees pending changesets and opens a "version packages" PR (`changeset version`, then
   `node scripts/release.ts sync-version`, which writes the version into `packages/core/src/version.ts`,
   `server.json`, both `plugin.json` files and both `.mcp.json` files).
3. Merging that PR makes the version unpublished: `plan` says `publish`. `build` runs every check, packs the CLI and
   records checksums. `publish` (environment `release`, needs approval) verifies the checksums, attests provenance
   and **stages** the tarball on npm with provenance (npm trusted publishing). A maintainer approves it on npmjs.com
   with 2FA.
4. Run the workflow again (Actions → Release → Run workflow, or rerun the last run). `plan` says `publish` until
   the version is on npm, in a GitHub Release and in the MCP Registry, and every step skips what is already done.
   This run attaches npm's own tarball (checked against its integrity) to the GitHub Release, and `registry`
   publishes `server.json` to the MCP Registry, signed in with GitHub OIDC. If a step fails, run it again the same
   way.

## One-time setup

- npm: create the package, configure trusted publishing for this repository and `release.yml`, require 2FA.
- GitHub: environment `release` (required reviewers), then the variable `LB_RELEASE_ENABLED=true` (only after the
  spike: pending decision 3). The `live` environment (secrets `LB_LIVE_ENVIRONMENT_ID`, `LB_LIVE_API_KEY`) waits for a
  dedicated demo sandbox; never put a client's sandbox there (pending decision 1).
- Before releasing, review merged contributions for private terms: CI does not run the denylist (pending decision 6).

## Checks you can run locally

```sh
node scripts/release.ts sync-version --check
GH_TOKEN=$(gh auth token) node scripts/release.ts plan   # without a token GitHub may rate-limit the check
pnpm build && pnpm check:package && pnpm smoke:stdio
```
