# Pending decisions: phase 0–1

Questions only the owner can answer. Each records the options weighed, the decision and its date.

| # | Question | Decision (2026-12-10) | Consequences |
|---|---|---|---|
| 1 | Which data space runs the spike and the live suite? | **A client sandbox, locally only.** | The spike runs on the owner's machine. RESULTS.md records behaviour only (status codes, limits, header names, error shapes), never identifiers, codes, attribute names or data. The `live.yml` CI job stays unconfigured (no `live` environment secrets) until a dedicated demo sandbox exists. |
| 2 | Default API: Catalog Service or Live Search GraphQL? | **Catalog Service** (`LB_API=catalog-service`). | No change. `search` stays selectable per scope. |
| 3 | Publish 0.1.0 before the spike confirms the to-verify facts? | **No: spike first.** | P1-06 depends on P0-02; `LB_RELEASE_ENABLED` stays unset until then. |
| 4 | `get_product` on `productSearch` or `products(skus:)`? | **Switch to `products(skus:)` if the spike shows equal view data at equal or lower cost.** | Tool name and output shape unchanged; it then finds products hidden from search, which diagnosis can use. Tracked in P0-02 follow-ups. |
| 5 | How plugin users store the key | **Sensitive plugin `userConfig` only** for v1. | No keychain or key-file mode. Revisit for `serve` (phase 2). |
| 6 | How CI gets the private denylist | **Local pre-commit hook only**; no CI secret. | `ci.yml` does not pass `LB_DENYLIST`; contributors' PRs are not checked against private terms, so maintainers review incoming PRs for them. The script still accepts `LB_DENYLIST` for local use. |
