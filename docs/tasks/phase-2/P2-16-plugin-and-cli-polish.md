---
id: P2-16
title: Plugin and CLI polish
status: todo
depends: [P1-06]
adr: ADR-0002
---

# P2-16: Plugin and CLI polish

Make the local experience smooth before teams arrive.

## Acceptance

- [ ] Plugin starts in setup mode when no key is set: `whoami` explains what to configure instead of every tool failing
- [ ] Skills pick one livesearch-bridge server when several are connected
- [ ] New commands: `/ls-audit` (query check), `/ls-facet`, `/ls-status`
- [ ] `doctor` checks the MCP client config files it knows and the plugin version against the package version (one version source)
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
