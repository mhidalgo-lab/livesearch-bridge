---
id: P7-07
title: Tool: get_search_performance
status: todo
depends: [P7-02]
adr: ADR-0008
---

# P7-07: Tool: get_search_performance

Popular queries, zero-result queries and click-through, for a window, where the admin API exposes them (to-verify).

## Acceptance

- [ ] Window and limits validated; numbers reported as the service gives them, with their window
- [ ] Query text from shoppers is untrusted: envelope only
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
