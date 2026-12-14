---
id: P8-03
title: Approval through elicitation and an approval page
status: todo
depends: [P8-02]
adr: ADR-0010
---

# P8-03: Approval through elicitation and an approval page

A person approves the exact change outside the model.

## Acceptance

- [ ] MCP elicitation where the client supports it; an out-of-band approval page on `serve` and the Worker otherwise (needs phase 5)
- [ ] Approval bound to one attempt and one diff; no replay
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
