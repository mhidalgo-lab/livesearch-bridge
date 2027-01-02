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

## A patch of an older minor

From 1.0 the previous minor gets security fixes for 3 months ([versioning](../guide/versioning.md#security-fixes)). They
are released from a branch `release/X.Y`, with the same three actions. For the newest minor, release from `main`.

1. Create the branch from the newest tag of that minor. Its checks must have passed, or the branch rules refuse it.

   ```sh
   git fetch --tags && git push origin 'refs/tags/v1.2.3^{commit}:refs/heads/release/1.2'
   ```

2. When `main` has changed the release since then, open a pull request **to `release/1.2`** that brings over `release.yml`
   and what it needs (`scripts/release.ts`, `docker/Dockerfile`).
3. Fix the problem on `main` first. Then `git cherry-pick -x` the fix on a branch from `release/1.2`, with a **patch**
   changeset, and open a pull request to `release/1.2`. Resolve what does not apply by hand, and never bring over a
   database migration: its number is already taken in the next minor, so a later upgrade would skip one of the two.
4. Merge the version PR that opens against `release/1.2`, then approve the environment and the staged version as above.
5. Add the release's section of `apps/cli/CHANGELOG.md` to `main` by hand.

The branch releases `1.2.*` only. Such a patch never becomes the default: npm gets the tag `release-1.2` and not `latest`,
the image gets `1.2.4` and `1.2` and not `latest`, the GitHub Release is not marked latest, and the MCP Registry does not
list it. Users install it by version.

The browser tests run on pull requests to the branch, not after the merge. Renovate does not update these branches, so a
new advisory can fail the dependency audit there: update that dependency by hand in a pull request.

## What this repository provides

- `pnpm version-packages`: `changeset version`, then `node scripts/release.ts sync-version`, which writes the version into
  `packages/core/src/version.ts`, `server.json`, both `plugin.json` files, the plugin's `.mcp.json` and `launch.mjs`, and `mcp.json`.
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
2. GitHub: environment `release` with a required reviewer, limited to `main` and `release/*`; the variable `LB_RELEASE_ENABLED=true`.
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

## Verify a release

What a user can check, run for 0.9.0 on 2026-12-24 with every command passing. `gh` needs a signed-in account.

```sh
v=0.9.0
signer=mhidalgo-lab/bridge-release/.github/workflows/release.yml
gh release download "v$v" --repo mhidalgo-lab/livesearch-bridge && sha256sum -c SHA256SUMS

# Provenance of each asset: from GitHub, or from the bundle attached to the release
gh attestation verify "livesearch-bridge-$v.tgz" --repo mhidalgo-lab/livesearch-bridge --signer-workflow "$signer"
gh attestation verify "livesearch-bridge-$v.tgz" --repo mhidalgo-lab/livesearch-bridge --signer-workflow "$signer" \
  --bundle "livesearch-bridge-$v.intoto.jsonl"
# The SBOM (CycloneDX) of the tarball
gh attestation verify "livesearch-bridge-$v.tgz" --repo mhidalgo-lab/livesearch-bridge --signer-workflow "$signer" \
  --predicate-type https://cyclonedx.org/bom

# npm: registry signatures and provenance of the installed packages
npm install "livesearch-bridge@$v" && npm audit signatures
```

The tarball on the GitHub Release is npm's own file: its SHA-512 equals `npm view livesearch-bridge@$v dist.integrity`.
The image is verified as the [Docker guide](../guide/docker.md#verify-before-you-run) says. GitHub Releases up to 0.8.0
have no provenance attached, and it is not added afterwards: an attestation made now would not describe that build.

## Outbound hosts of the workflows

Jobs run behind harden-runner. Where the hosts a job needs are known, anything else is blocked (`egress-policy: block`).
The lists come from what harden-runner recorded in the 161 runs from December 2026, not from guesses; the recording of a run
is linked in its job log.

| Job | Policy | Runs seen | Notes |
|---|---|---|---|
| CI: check, DCO | block | 77, 25 | |
| CI: workflow lint, pull request title | block | 0 | New: the hosts come from what the steps download |
| Security: CodeQL, gitleaks, audit, dependency review | block | 44, 44, 44, 27 | CodeQL also gets `release-assets.githubusercontent.com`, not seen yet: a new CodeQL bundle that the runner does not carry comes from there |
| E2E: ZAP | block | 36 | |
| E2E: browser | audit | 35 | The Ubuntu mirror differs between runners |
| Scorecard | audit | 0 | New, and it publishes through Sigstore; move it to block once some runs are recorded |
| Docs site | audit | 0 | New; move it to block once some runs are recorded |
| Live, Schema drift | audit | 0 | Never run in CI yet |
| CI: macOS and Windows | none | | Not monitored. Runs on `main`, weekly and by hand, not on pull requests, so it is not a required check |
| Release, Docker | in the shared workflow | | The jobs that sign or publish block already |

A blocked host shows in the job's harden-runner summary. Add it only when you can say which step needs it.

## Pinned tools

Renovate proposes every update, and nothing is repeated by hand: actions and the shared workflow by commit, npm packages,
base images by digest, and through `customManagers` in `renovate.json` the gitleaks archive (version and checksum in one pull
request) and the ZAP image. The Docker build takes pnpm's version from `packageManager`.

## Branch rules

`.github/rulesets/main.json` is the ruleset for `main`, and `release.json` the same one for `release/*`. A pull request is
required (with no approval, since there is one maintainer) and can only be squashed, its conversations must be resolved, the
checks below must pass, and nobody can force-push or delete the branch. The files are the source; GitHub does not read them,
so an owner applies them:

```sh
gh api --method POST repos/mhidalgo-lab/livesearch-bridge/rulesets --input .github/rulesets/main.json
# later changes: find the id with `gh api repos/mhidalgo-lab/livesearch-bridge/rulesets`, then
gh api --method PUT repos/mhidalgo-lab/livesearch-bridge/rulesets/<id> --input .github/rulesets/main.json
```

A required check that never reports blocks every pull request, so:

- **Only workflows without a path filter are required.** The browser and ZAP jobs are not, nor is any job of another
  path-filtered workflow, nor Scorecard, which runs only on `main`.
- **`pnpm lint` compares the names.** It fails when a required check matches no job that runs on every pull request, for
  example after a job is renamed or a Node version leaves the matrix. The rules themselves still have to be updated: apply
  the new file before merging that pull request.
- **The version PR needs one click.** `github-actions[bot]` opens and updates it, so its runs wait as *action required*. Use
  **Approve workflows to run** on the pull request; the same runs then start and report to its head commit, as they did for
  0.9.0. A new push by the bot needs the approval again. If the button is missing, close and reopen the pull request: runs
  started by a person need no approval.
- **Branches must be up to date** with `main` before merging, as in the other bridges.

There is no bypass list. In an emergency an owner sets the ruleset to *Disabled* and back; both are in the audit log. The
release itself needs no exception: it pushes a tag and its own branch, never `main`.
