# Docker

An unofficial, read-only MCP server for Adobe Live Search (not affiliated with Adobe), as a small container image:
`ghcr.io/mhidalgo-lab/livesearch-bridge`. Multi-arch (linux/amd64, linux/arm64), distroless Node 24, no shell, runs
as uid 65532.

Tags: `X.Y.Z` (exact), `X.Y` and `latest`. `latest` is only ever the highest version published to npm.

## Run

The image runs `serve` by default. **`serve` is available from 0.3.0**; the image is first published with that
release. Until then the stdio server (`npx livesearch-bridge`) is the way to run it
([quick start](quickstart-local.md)).

The master key goes in a file that the container can read, not in an environment variable (`LB_MASTER_KEY` shows in
`docker inspect` and in the process environment). Mount it read-only; with Compose or Swarm use a Docker secret
(`/run/secrets/...`, see the [self-hosting guide](self-hosting.md)). The key file must be readable by uid 65532 and by
nobody else (mode 0400 or 0600); the server warns when group or other can read it.

```sh
umask 077
mkdir -p keys && openssl rand -base64 32 > keys/master.key
sudo chown 65532:65532 keys/master.key   # the image's user; mode stays 0600

docker run -d --name livesearch-bridge \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8787:8787 \
  -v livesearch-bridge-data:/data \
  -v "$PWD/keys/master.key:/run/secrets/lb_master_key:ro" \
  -e LB_MASTER_KEY_FILE=/run/secrets/lb_master_key \
  ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0
```

- `/data` is the only writable path and holds the state database (`LB_DB_PATH=/data/livesearch-bridge.db`). Use a
  named volume or a bind mount owned by uid 65532, and back it up. Without a volume the data goes with the container.
- `--read-only` works; `--tmpfs /tmp` is a precaution for anything that needs scratch space.
- The server listens on `0.0.0.0:8787` inside the container (`LB_SERVE_HOST`, `LB_SERVE_PORT`). Publish it on
  loopback as above and put a TLS reverse proxy in front for anything else.
- Configuration is the same `LB_*` variables as everywhere else ([configuration](configuration.md)); pass secrets
  with a mounted file or your orchestrator's secret store, not on the command line. Set `LB_TRUST_PROXY=true` only
  when a reverse proxy you run sits in front and sets `X-Forwarded-For`; without one a client could choose its own
  address.

For a compose file with a read-only root, a volume and the master key as a secret, reverse-proxy examples, backups and
key rotation, see the [self-hosting guide](self-hosting.md).

## Health

The image declares a `HEALTHCHECK` that runs `livesearch-bridge healthcheck`: a request to
`http://127.0.0.1:$LB_SERVE_PORT/healthz` with a 3 second timeout. It reads only `LB_SERVE_PORT`. Check with
`docker inspect --format '{{.State.Health.Status}}' livesearch-bridge`.

Other commands work too, for example `docker run --rm --read-only ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0 version`.

## Verify before you run

From 0.8.1, images are signed keyless with Sigstore by the release workflow the bridge servers share,
`mhidalgo-lab/bridge-release`, and carry SLSA provenance and an SBOM as attestations:

```sh
cosign verify ghcr.io/mhidalgo-lab/livesearch-bridge:<version> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/mhidalgo-lab/bridge-release/\.github/workflows/release\.yml@' \
  --certificate-github-workflow-repository mhidalgo-lab/livesearch-bridge
gh attestation verify oci://ghcr.io/mhidalgo-lab/livesearch-bridge:<version> --repo mhidalgo-lab/livesearch-bridge \
  --signer-workflow mhidalgo-lab/bridge-release/.github/workflows/release.yml
```

Both checks matter: the first names the workflow that signed, the second the repository it signed for. Add
`--predicate-type https://cyclonedx.org/bom --format json` to the second command to read the SBOM.

Images up to 0.8.0 were signed by this repository's own workflow. Verify them with
`--certificate-identity https://github.com/mhidalgo-lab/livesearch-bridge/.github/workflows/release.yml@refs/heads/main`
instead of the last two `cosign` options, and without `--signer-workflow`.

For production, pin by digest (`image@sha256:...`) after verifying.

## Build it yourself

```sh
docker build -f docker/Dockerfile -t livesearch-bridge .
```

The build installs from `pnpm-lock.yaml` (`--frozen-lockfile`), builds, and runs `pnpm deploy --prod` for the CLI, so
the runtime tree holds the built bundle and only its third-party production dependencies at the versions and
integrity hashes the lockfile pins; nothing is resolved again at build time.
