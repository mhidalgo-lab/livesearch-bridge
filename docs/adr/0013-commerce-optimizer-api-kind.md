# ADR-0013: Commerce Optimizer as a third API kind

- Status: Accepted (2026-12-14)
- Date: 2026-12-14

## Context

Adobe Commerce Optimizer serves a composable catalog through Merchandising Services GraphQL. It is scoped by
catalog view, price book and policies, not by website, store and store view (RESEARCH.md, "Commerce Optimizer
(catalog views)"). A store that only has this catalog cannot use livesearch-bridge today. ADR-0011 defines a scope
with an API kind (`catalog-service` or `search`). Everything below is from public documentation; no sandbox was
available, so the facts are `to-verify`.

Compared with Catalog Service:

| | Catalog Service | Commerce Optimizer |
|---|---|---|
| Host | two fixed hosts (production, sandbox) | `{region}-{environment}.api.commerce.adobe.com`, tenant id in the path |
| Scope | environment id, website, store, store view, customer group headers | `AC-View-ID`, optional `AC-Price-Book-ID`, optional `AC-Policy-*` |
| Key | `X-Api-Key` always | none for public views; signed JWT for private views |
| Shared queries | `productSearch`, `products`, `attributeMetadata`, `refineProduct`, `variants` | the same names |
| Different queries | `categories` | `categoryTree`, `navigation`, `searchCategory`, `recommendationsByUnits` |
| Customer group | header, SHA-1 of the id | none; policies and price books take its place |

## Options

1. **A third API kind, `optimizer`, in the scope model.** A scope of this kind has its own fields (region,
   environment, tenant id, view id, price book id, policies). Tools stay the same where the query exists on both.
2. **A separate mode** with its own configuration and tools. Clean, but doubles the tool surface and the docs.
3. **Out of scope** until a user asks.

## Proposed decision

Option 1, in two steps, and only after a sandbox check of the `to-verify` rows:

- The scope becomes a union keyed by API kind. Existing scopes do not change. `whoami` shows the kind.
- First version: public catalog views only. No private-view JWT: signing needs a private key, which would be a new
  secret type and a new threat. Revisit with its own ADR.
- Tools that exist on both services run on both. Tools that need a missing query (for example `get_categories`)
  answer with a clear "not available for this API kind" error, not an empty result.
- Hard rule 7 needs a change: the fixed host list gains a pattern with a closed list of regions and the
  `sandbox` environment, and the tenant id is validated (letters, digits, hyphen) before it goes into the path.
  This ADR, once accepted, is that change.
- `AC-Policy-*` names come from configuration only, checked against a strict header-name pattern, so a tool
  argument can never add a header (hard rule 4).
- Customer group does not apply: `customer_group` is refused on an `optimizer` scope, with a message.

## Consequences

- Stores with only the composable catalog can use the existing tools.
- The scope type, `whoami`, doctor and the fake Live Search all grow a second shape; the fake needs a view-scoped
  mode. This is the task of P2-11.
- Risk: the documentation is thin (no production host, no introspection or rate-limit information). If the sandbox
  check contradicts the table above, this ADR is revised before any code.
- The owner accepted option 1 on 2026-12-14 and asked for P2-11 in phase 2, before a sandbox check. The
  facts stay `to-verify` in RESEARCH.md and the code treats them defensively; a sandbox check that contradicts them
  reopens this ADR.
- Built in P2-11 (first version): public views only, `productSearch` (search, facets), `products`, `attributeMetadata`,
  `variants` and `refineProduct` run on an optimizer scope; the category tree, suggestions, search checks and
  customer-group diagnostics are refused with "not available for this API kind". Hard rule 7 now names the host
  pattern. `categoryTree` support is a later step once a sandbox shows its shape.
