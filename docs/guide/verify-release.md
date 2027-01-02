# Verify a release

Every release is built by GitHub Actions from this repository and signed without a long-lived key. These commands check
that what you downloaded is what the workflow built. They were last run against 0.9.0, on 2026-12-24.

The build runs in the workflow the bridge servers share, `mhidalgo-lab/bridge-release`. So two things have to match: the
workflow that **signed**, and the repository it signed **for**. The commands check both.

## npm package

npm publishes the package with a provenance statement. In a project that has it installed:

```sh
npm install livesearch-bridge@0.9.0
npm audit signatures
```

npm reports how many packages have verified registry signatures and attestations, and fails if one does not match.
A global install does not run this check, so install the version you have verified (`npm install -g livesearch-bridge@0.9.0`).

## GitHub Release files

A release has the npm tarball, an SBOM (CycloneDX), `server.json`, their checksums and the provenance. You need the
[GitHub CLI](https://cli.github.com/):

```sh
gh release download v0.9.0 --repo mhidalgo-lab/livesearch-bridge
sha256sum -c SHA256SUMS
gh attestation verify livesearch-bridge-0.9.0.tgz --repo mhidalgo-lab/livesearch-bridge \
  --signer-workflow mhidalgo-lab/bridge-release/.github/workflows/release.yml
```

- On macOS use `shasum -a 256 -c SHA256SUMS`.
- `--signer-workflow` is needed: without it the command fails, because the signing workflow is in another repository.
- The checksums alone prove little: they come from the same place as the files. The attestation is the real check.
- The same command verifies the SBOM (`livesearch-bridge-0.9.0.cdx.json`).
- To check without asking GitHub for the attestation, add `--bundle livesearch-bridge-0.9.0.intoto.jsonl`.

The tarball is the file npm serves, byte for byte: `npm pack livesearch-bridge@0.9.0` gives the same checksum.

## Container image

You need [cosign](https://docs.sigstore.dev/cosign/) for the first check and the GitHub CLI for the second:

```sh
cosign verify ghcr.io/mhidalgo-lab/livesearch-bridge:0.9.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/mhidalgo-lab/bridge-release/\.github/workflows/release\.yml@' \
  --certificate-github-workflow-repository mhidalgo-lab/livesearch-bridge
gh attestation verify oci://ghcr.io/mhidalgo-lab/livesearch-bridge:0.9.0 --repo mhidalgo-lab/livesearch-bridge \
  --signer-workflow mhidalgo-lab/bridge-release/.github/workflows/release.yml
```

To read the SBOM, add `--predicate-type https://cyclonedx.org/bom --format json` to the second command.

Then pin the digest you verified, because a tag can move:

```sh
docker buildx imagetools inspect ghcr.io/mhidalgo-lab/livesearch-bridge:0.9.0    # prints "Digest: sha256:..."
docker pull ghcr.io/mhidalgo-lab/livesearch-bridge@sha256:<digest>
```

### Images up to 0.8.0

This repository's own workflow signed them. Verify them with
`--certificate-identity https://github.com/mhidalgo-lab/livesearch-bridge/.github/workflows/release.yml@refs/heads/main`
instead of the last two `cosign` options, and without `--signer-workflow`.

## Cloudflare Worker

The Worker is not published as a file: you build it from the source. Check out the release's tag (`git checkout v0.9.0`)
before you run [the setup script](cloudflare.md#set-up-with-the-script).

## If a check fails

Do not use the file. Check the version and the command first; if it still fails, report it privately through the
[security policy](../../SECURITY.md).
