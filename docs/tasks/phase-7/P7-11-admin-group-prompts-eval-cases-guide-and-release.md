---
id: P7-11
title: Admin group: prompts, eval cases, guide and release 0.7.0
status: done
depends: [P7-05, P7-06, P7-07, P7-10]
adr: ADR-0001
---

# P7-11: Admin group: prompts, eval cases, guide and release 0.7.0

Close the phase.

## Acceptance

- [x] Prompts and skills for merchandising questions
- [x] Router and LLM eval cases; hostile coverage (router cases for every admin tool in `scripts/evals/dataset.json`, which the paid LLM eval reads too; hostile coverage for every admin tool)
- [x] Admin setup guide; live verification (2026-12-23); 0.7.0 released (2026-12-22)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Note: the admin setup guide is `docs/guide/admin-tools.md` and the prompts are `explain-product-ranking`, `review-merchandising-rules`, `review-search-performance` and `audit-facet-config`. Every admin tool answered on a testing data space through the read-only fetch (`live/tools.live.test.ts`).
