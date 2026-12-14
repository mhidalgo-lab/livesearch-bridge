---
id: P2-17
title: Evals and descriptions for the new tools
status: todo
depends: [P2-03, P2-05, P2-06, P2-07]
adr: ADR-0008
---

# P2-17: Evals and descriptions for the new tools

Every new tool must be picked for the right question and not for the wrong one.

## Acceptance

- [ ] Router eval cases for every new tool, including near-miss cases between similar tools
- [ ] One LLM eval run with Claude recorded in `docs/dev/evals.md`; descriptions tuned from the misses
- [ ] A CI check on the size of `tools/list` with all groups selected, with headroom
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
