---
id: P2-14
title: Resources: scopes, attributes and categories
status: todo
depends: [P2-01]
adr: ADR-0008
---

# P2-14: Resources: scopes, attributes and categories

Let clients that read resources see configuration and metadata without a tool call.

## Acceptance

- [ ] `livesearch://scopes` (names, kinds, store view, group names; never keys)
- [ ] Resource templates `livesearch://scopes/{scope}/attributes` and `livesearch://scopes/{scope}/categories` (capped)
- [ ] Reference resources for sort rules and visibility values; upstream text in resources follows the envelope rules
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
