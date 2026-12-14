---
id: P7-05
title: Tool: explain_query_rules
status: todo
depends: [P7-03, P7-04]
adr: ADR-0008
---

# P7-05: Tool: explain_query_rules

Why a SKU is pinned, buried or hidden for a phrase: the rules and synonyms that apply now, set beside the live result list.

## Acceptance

- [ ] Matches rule conditions to the phrase or category using documented semantics; unknown semantics reported as unknown
- [ ] Shows each affected SKU's live rank and which rule acts on it
- [ ] Declared cost asserted; description states it if 5 or more
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
