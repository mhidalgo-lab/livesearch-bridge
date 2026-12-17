---
id: P10-09
title: Version PR for shipped dependency updates
status: done
depends: [P1-05]
adr: ADR-0001
---

# P10-09: Version PR for shipped dependency updates

Renovate's pull requests carry no changeset. After they merge, `plan` stays in mode `none` and no version PR opens, so
runtime dependency updates and a new container base image wait on `main` until someone writes a changeset by hand.

Renovate cannot add the changeset itself:

- The hosted app does not run `postUpgradeTasks` commands.
- A workflow that pushes a changeset onto Renovate's branch with `GITHUB_TOKEN` starts no workflows, so the required
  checks never run on the new head, and Renovate stops updating edited branches.

The release workflow therefore detects the changes itself.

## Acceptance

- [x] `plan`, for a fully released version, compares what ships with tag `v<version>` through the contents API.
  - What ships: the CLI's third-party dependencies, those of the bundled workspace packages, and the runtime base
    image.
  - If anything differs, the mode is `version` and a notice names the changes.
- [x] The version job writes `.changeset/dependency-updates.md` (a patch) before `pnpm version-packages`. It is
  consumed in the same run and never committed to `main`.
- [x] Dev tooling, `apps/worker`, the build image and transitive-only updates do not count.
- [x] Nothing publishes on its own: the version PR and the release approvals are unchanged.
- [x] Tests (pure helpers, plan decision, the bundled list in step with tsdown, the workflow step order), docs
  (`docs/dev/releasing.md`, `.changeset/README.md`), THREAT_MODEL T8.
