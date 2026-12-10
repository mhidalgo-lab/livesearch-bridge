# Lessons learned

Principles this project follows, each with the reason and where it is applied. New lessons are appended with the
next number when something surprises us. Live Search specific lessons start at L-100.

## MCP and clients

**L-001 Tool descriptions are the interface.** Models pick tools from names and descriptions alone. Start with the
purpose, name the confusable neighbour, say whether the tool pages, and keep it short. *Applied:* `catalogue.test.ts`
lints, router eval.

**L-002 `tools/list` is paid on every turn.** Every byte of schema and description is context the client re-sends.
Keep a size budget and treat growth as a decision. *Applied:* 24 KB budget in tests and the smoke test.

**L-003 Validate input yourself.** SDK validation errors are generic and may echo the value. Our own validation
names the argument, gives a hint and never echoes. *Applied:* `server.ts` `advertisedSchema` and `parseInput`.

**L-004 stdout belongs to the protocol.** One stray `console.log` breaks a stdio client. *Applied:* stderr logger.

**L-005 Errors are results, not crashes.** A tool error returns `isError` with a stable code first in the text
(`LB_CODE: …`), a hint and machine-readable `_meta`, so a model can recover. *Applied:* `errors.ts`.

**L-006 Setup mode beats a crash.** Without configuration the server still starts and offers one tool that explains
what is missing; a client that cannot start a server shows nothing useful. *Applied:* `stdio.ts`.

## Tool design

**L-010 Shared argument vocabulary.** The same concept has the same argument name everywhere (`limit`, `cursor`,
`scope`, `customer_group`, `sku`…). *Applied:* `ARGUMENT_VOCABULARY` lint.

**L-011 Cursors are opaque and bound.** A cursor carries the tool, scope and query it belongs to and is refused
elsewhere. *Applied:* `paging.ts`.

**L-012 Composite tools declare worst-case cost.** A diagnosis that needs eight requests says so, and the budget can
hide it. *Applied:* `cost`, `hiddenByBudget`.

**L-013 Report what was read, nothing more.** A diagnosis returns per-check status (pass, fail, unknown) instead of a
confident story. *Applied:* `diagnose_product_visibility`.

## Upstream client

**L-020 Retry only what is safe to retry.** 429, 502, 503, 504 and network errors; full jitter; a small cap; a long
`Retry-After` means give up and say so. *Applied:* `graphql/client.ts`.

**L-021 Partial data is data plus warnings.** GraphQL returns data and errors together; keep the data, surface the
errors as warnings. *Applied:* `interpret()` in the client.

**L-022 Cap bytes before parsing.** *Applied:* `readCapped`.

## Supply chain and release

**L-030 Pin everything, wait before upgrading.** Exact versions, a minimum release age, SHA-pinned actions.

**L-031 Release is off until someone turns it on.** The pipeline exists and is tested, gated by a repository
variable and an approval environment.

## Live Search

**L-100 The store code is the store group code.** `Magento-Store-Code` takes the store group code
(`main_website_store`), not the store view code; mixing them up gives empty or wrong results. *Applied:* `whoami`
hints, configuration guide.

**L-101 Customer groups are hashed.** The header takes the SHA-1 of the group id. Accept ids and hash them; accept
40-hex values as already hashed. *Applied:* `scope.ts`.

**L-102 `productView: null` is a signal.** It means view data is missing for this scope, not that the product does
not exist. *Applied:* normalisation notes, `get_product`.

**L-103 Visibility decides the page.** Search shows items visible in Search; category pages show items visible in
Catalog. A product can be in one and not the other. *Applied:* `diagnose_product_visibility`.

**L-104 An unregistered environment id fails quietly on some queries.** With an environment id the endpoint does not
know, `productSearch` errors with "Merchant registry not found", but `products(skus:)` and `categories` return empty
results without any error. Read empty results as "maybe the wrong environment" until a search has succeeded.
*Applied:* the client maps the registry error to `LB_UPSTREAM_REJECTED` with a hint about `LB_ENVIRONMENT`; the probe
warns.
