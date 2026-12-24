# SPDX-License-Identifier: Apache-2.0
# livesearch-bridge image (docs/guide/docker.md). Build from the repository root:
#   docker build -f docker/Dockerfile -t livesearch-bridge .
# Both base images are pinned by digest; Renovate keeps the digests and tags current.
# The build stage runs on the builder's own platform and the last stage only copies files (the dependencies are pure
# JavaScript), so arm64 needs no emulation. The shared release build has none: a RUN in the last stage fails there.

# ---- build: install from the lockfile, build, and deploy the CLI with only its production dependencies. The runtime
# tree comes from pnpm-lock.yaml (every version and integrity hash pinned there), never from a fresh resolution. The CLI
# bundles the workspace packages, so /app holds its built dist/ and the third-party packages it imports at runtime.
# The documentation site (site/) is not installed.
# node:24-bookworm-slim
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
# Keep in step with "packageManager" in the root package.json.
ARG PNPM_VERSION=12.26.0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter '!livesearch-bridge-docs-site' \
 && pnpm build \
 && pnpm --filter livesearch-bridge deploy --prod /app \
 && mkdir -p /data \
 && rm -rf /root/.npm /root/.cache

# ---- runtime: distroless Node 24, no shell, non-root (uid 65532)
# gcr.io/distroless/nodejs24-debian13:nonroot
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe
LABEL org.opencontainers.image.title="livesearch-bridge" \
      org.opencontainers.image.description="Unofficial MCP server for Adobe Live Search and Catalog Service. Unofficial, not affiliated with Adobe." \
      org.opencontainers.image.source="https://github.com/mhidalgo-lab/livesearch-bridge" \
      org.opencontainers.image.url="https://github.com/mhidalgo-lab/livesearch-bridge" \
      org.opencontainers.image.documentation="https://github.com/mhidalgo-lab/livesearch-bridge/blob/main/docs/guide/docker.md" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /app /app
# /data is the only writable place: the state database lives there.
COPY --from=build --chown=65532:65532 /data /data
ENV NODE_ENV=production \
    LB_SERVE_HOST=0.0.0.0 \
    LB_DB_PATH=/data/livesearch-bridge.db
WORKDIR /app
USER 65532:65532
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "/app/dist/index.mjs", "healthcheck"]
ENTRYPOINT ["/nodejs/bin/node", "/app/dist/index.mjs"]
CMD ["serve"]
