# Docker

An unofficial, read-only MCP server for Adobe Live Search (not affiliated with Adobe), as a small container image:
`ghcr.io/mhidalgo-lab/livesearch-bridge`. Multi-arch (linux/amd64, linux/arm64), distroless Node 24, no shell, runs
as uid 65532.

Tags: `X.Y.Z` (exact), `X.Y` and `latest`. `latest` is only ever the highest released version.

## Run

The image runs `serve` by default. **`serve` is available from 0.3.0**; the image is first published with that
release. Until then the stdio server (`npx livesearch-bridge`) is the way to run it
([quick start](quickstart-local.md)).

```sh
docker run -d --name livesearch-bridge \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8787:8787 \
  -v livesearch-bridge-data:/data \
  ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0
```

- `/data` is the only writable path and holds the state database (`LB_DB_PATH=/data/livesearch-bridge.db`). Use a
  named volume or a bind mount owned by uid 65532, and back it up. Without a volume the data goes with the container.
- `--read-only` works; `--tmpfs /tmp` is a precaution for anything that needs scratch space.
- The server listens on `0.0.0.0:8787` inside the container (`LB_SERVE_HOST`, `LB_SERVE_PORT`). Publish it on
  loopback as above and put a TLS reverse proxy in front for anything else.
- Configuration is the same `LB_*` variables as everywhere else ([configuration](configuration.md)); pass secrets
  with `--env-file` or your orchestrator's secret store, not on the command line.

For a compose file with a read-only root, a volume and the master key as a secret, reverse-proxy examples, backups and
key rotation, see the [self-hosting guide](self-hosting.md).

## Health

The image declares a `HEALTHCHECK` that runs `livesearch-bridge healthcheck`: a request to
`http://127.0.0.1:$LB_SERVE_PORT/healthz` with a 3 second timeout. It reads only `LB_SERVE_PORT`. Check with
`docker inspect --format '{{.State.Health.Status}}' livesearch-bridge`.

Other commands work too, for example `docker run --rm --read-only ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0 version`.

## Verify before you run

Images are signed keyless with cosign from the release workflow, and carry an SBOM and SLSA provenance:

```sh
cosign verify ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0 \
  --certificate-identity-regexp '^https://github\.com/mhidalgo-lab/livesearch-bridge/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

docker buildx imagetools inspect ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0 --format '{{ json .SBOM }}'
docker buildx imagetools inspect ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0 --format '{{ json .Provenance }}'
```

For production, pin by digest (`image@sha256:...`) after verifying.

## Build it yourself

```sh
docker build -f docker/Dockerfile -t livesearch-bridge .
```

The build packs `apps/cli` and installs that tarball with production dependencies only, the same bytes npm users get.
