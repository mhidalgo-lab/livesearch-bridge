---
id: P2-13
title: Prompts and argument completion
status: done
depends: [P2-05, P2-07]
adr: ADR-0008
---

# P2-13: Prompts and argument completion

More guided workflows, and completion so people do not have to remember codes.

## Acceptance

- [x] New prompts: audit search quality for a list of queries, investigate a facet, compare two store views or groups, check a category listing before a launch
- [x] `completion/complete` for prompt and resource arguments: scope names, customer group names, attribute codes, category paths (from caches; no upstream call just to complete)
- [x] Prompt text treats every argument as data
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
