# Changesets

Every pull request that changes the published `livesearch-bridge` package adds a changeset:

```sh
pnpm changeset
```

Dependency updates from Renovate need none: when a runtime or bundled dependency, or the container base image, differs
from the last release tag, the release workflow writes a patch changeset listing them in the version job (it is
consumed in the same run). Transitive-only updates that users would notice still need one by hand.

See [docs/dev/releasing.md](../docs/dev/releasing.md).
