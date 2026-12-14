# Pending decisions: phases 2–10

Questions only the owner can answer before or during the phases planned on 2026-12-12. Each row gives a
recommendation; the decision and its date are filled in when made.

| # | Question | Options | Recommendation | Decision |
|---|---|---|---|---|
| 1 | When does the admin read group (phase 7) start? | (a) after phase 6, in order; (b) beside phases 3–6, once phase 2 and the admin spike (P0-04) are done | **(b)**: it serves single users on stdio and answers the most asked merchandising question ("why is this SKU here?") without any server work | **(b)**, 2026-12-14: phase 7 starts once phase 2 and P0-04 are done, beside phases 3–6 |
| 2 | Is Adobe Commerce Optimizer (catalog views, policies, price books) in scope? | (a) spike, then decide (P2-10/P2-11); (b) out of scope until asked | **(a)**: a spike costs little and newer stores may only have this catalog | **(a)**, 2026-12-14: spike in P2-10; P2-11 only if its ADR accepts it |
| 3 | Product recommendations: build a read tool? | (a) spike, then decide (P2-12); (b) non-goal | **(a)** | **(a)**, 2026-12-14: spike in P2-12, then decide on `get_recommendations` |
| 4 | Search quality monitors (P9-03) with a webhook: in scope? | (a) yes, on `serve` and the Worker only; (b) no, `check_search_queries` on demand is enough | **(a)**: it is the main reason a team would host the server, beyond sharing a key | **(a)**, 2026-12-14: P9-03 as planned; the webhook needs an ADR (hard rule 7) |
| 5 | Is an admin panel (phase 5) needed, or are the admin API and CLI enough for small teams? | (a) panel as planned; (b) CLI and API only, panel later | **(a)**: OAuth in phase 6 needs the sign-in and consent screens anyway | **(a)**, 2026-12-14: full phase 5 before OAuth |
| 6 | Cache default (P2-15) | (a) on, short TTLs; (b) off by default | **(a)**, with `LB_CACHE=off` and the age in `_meta`, since the service itself caches at the edge | **(a)**, 2026-12-14: on by default, short TTLs, no `fresh` argument |
| 7 | Do writes (phase 8) cover merchandising rules or synonyms only? | (a) both, in two waves; (b) synonyms only | **(a)**, rules created disabled or scheduled, so nothing changes for shoppers without a second approved step | **(a)**, 2026-12-14: synonyms, then rules (disabled or scheduled first) |
