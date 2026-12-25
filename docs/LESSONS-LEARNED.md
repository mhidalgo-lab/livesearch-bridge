# Lessons learned

Principles this project follows, each with the reason and where it is applied. New lessons are appended with the
next number when something surprises us. Live Search specific lessons start at L-100.

## MCP and clients

**L-001 Tool descriptions are the interface.** Models pick tools from names and descriptions alone. Start with the
purpose, name the confusable neighbour, say whether the tool pages, and keep it short. *Applied:* `catalogue.test.ts`
lints, router eval.

**L-002 `tools/list` is paid on every turn.** Every byte of schema and description is context the client re-sends.
Keep a size budget and treat growth as a decision. *Applied:* budget in tests and the smoke test (24 KB in 0.1.0,
30 KB from 0.2.0 for 13 tools).

**L-003 Validate input yourself.** SDK validation errors are generic and may echo the value. Our own validation
names the argument, gives a hint and never echoes. *Applied:* `server.ts` `advertisedSchema` and `parseInput`.

**L-004 stdout belongs to the protocol.** One stray `console.log` breaks a stdio client. *Applied:* stderr logger.

**L-005 Errors are results, not crashes.** A tool error returns `isError` with a stable code first in the text
(`LB_CODE: …`), a hint and machine-readable `_meta`, so a model can recover. *Applied:* `errors.ts`.

**L-006 Setup mode beats a crash.** Without configuration the server still starts and offers one tool that explains
what is missing; a client that cannot start a server shows nothing useful. *Applied:* `stdio.ts`.

**L-007 `structuredContent` has no envelope.** Clients may hand structured output to a model without the text
around it, so the envelope alone does not cover it. Clean every string in it the same way, mark it in `_meta`, and
keep catalog text out of hints even as "did you mean" suggestions. *Applied:* `result.ts` `cleanStructured`,
`filters.ts`.

**L-008 Completion must not cost requests.** A completion request fires on every keystroke. Answer only from what is
already cached and return nothing when cold. *Applied:* `completion.ts` with `peekCached`.


## Tool design

**L-010 Shared argument vocabulary.** The same concept has the same argument name everywhere (`limit`, `cursor`,
`scope`, `customer_group`, `sku`…). *Applied:* `ARGUMENT_VOCABULARY` lint.

**L-011 Cursors are opaque and bound.** A cursor carries the tool, scope and query it belongs to and is refused
elsewhere. *Applied:* `paging.ts`.

**L-012 Composite tools declare worst-case cost.** A diagnosis that needs eight requests says so, and the budget can
hide it. *Applied:* `cost`, `hiddenByBudget`.

**L-013 Report what was read, nothing more.** A diagnosis returns per-check status (pass, fail, unknown) instead of a
confident story. *Applied:* `diagnose_product_visibility`.

**L-014 Accept names where people use names.** Users say "Jackets", not `apparel/jackets`. Resolve names against
the real tree, report how a value was matched, refuse ambiguity with candidates, and never match a path-shaped value
loosely: a hidden but valid path must not turn into a similar visible one. *Applied:* `categories.ts`.

**L-015 A batch tool's ceiling is a promise about every item.** Concurrent workers that stop early at the budget
edge can leave items unrun when in-flight work turns out cheaper (a cache hit, a local refusal). Re-check after the
pool drains, and let no single item's failure end the batch. *Applied:* `check_search_queries`.


## Upstream client

**L-020 Retry only what is safe to retry.** 429, 502, 503, 504 and network errors; full jitter; a small cap; a long
`Retry-After` means give up and say so. *Applied:* `graphql/client.ts`.

**L-021 Partial data is data plus warnings.** GraphQL returns data and errors together; keep the data, surface the
errors as warnings. *Applied:* `interpret()` in the client.

**L-022 Cap bytes before parsing.** *Applied:* `readCapped`.

**L-032 Cache by data class, never what may be partial.** Metadata changes rarely (10 minutes); search results
should feel live (30 seconds); a response with warnings may be partial and is not reused. Key by credential
fingerprint, scope and variables; count estimated heap, not wire bytes; never answer a connection check from cache.
*Applied:* `cache.ts`, `client.ts`.

**L-033 A host built from configuration is a closed pattern.** When an API's host depends on a tenant, build it from
a closed region list and a strictly validated id, never from free text. *Applied:* ADR-0013, `endpoints.ts`.


## Team server (phase 3)

**L-040 Put the state of a request in the request.** The SDK's stateless `createMcpHandler` builds a server per
request, and `authInfo.extra` is the supported way to hand it who the caller is and what they may reach. That kept
every request's access, scopes and limiters out of module scope (hard rule 3) without a framework of our own.
*Applied:* `http-app/src/mcp.ts`.

**L-041 One transaction primitive, so write for the smallest one.** D1 has `batch` (all or nothing) and no
interactive transactions; `node:sqlite` could do more. The storage layer uses only `batch`, so the same SQL and the same
code run on both. Check-then-write is replaced by statements that carry their own condition (`resealCredentials` only
updates a row that still holds the value it read). *Applied:* `packages/storage`, `SqlDriver`.

**L-042 Audit first, in the same batch.** Every configuration change goes into one batch with its audit row as the
first statement, so a change cannot exist without its row and a refused change leaves neither. A tool call's audit row
is the opposite: written after the call, never allowed to fail it. *Applied:* `sql-storage.ts`, `mcp.ts`.

**L-043 `node:sqlite` is enough, if you set the file up.** No native dependency to build, but the defaults need work:
create the file `0600` before SQLite does (it would use the umask) and tighten it through the same descriptor, WAL plus a
busy timeout, foreign keys on (off by default), and the `-wal`/`-shm` files get the same mode. *Applied:*
`storage-sqlite/src/sqlite.ts`.

**L-044 One answer for every reason.** A missing, expired, revoked or disabled token gives the same `401`; a missing
grant, a disabled workspace and an unknown name give the same `404`; a scope outside a grant gets the text of a scope
that does not exist. Probing then tells an attacker nothing, and the tests compare the answers instead of listing them.
*Applied:* `app.ts`, `access.ts`, `isolation*.test.ts`.

**L-045 Generate the matrix from the tables, and make a new row fail until it is covered.** The isolation tests take
the admin endpoints from the route table and the tools from the registry, compute the expected answer from the shape
of each grant, and fail when a route or tool has no sample. A hand-written list of cases is true on the day it is
written. *Applied:* `http-app/test/isolation*.test.ts`.

**L-046 Limit where every attempt passes.** A rate limit around `fetch` sees a URL, not a credential. Charging the
credential limit and the daily quota in the per-credential limiter of the client knows exactly which key an attempt
uses, including a pass-through key (limited by its fingerprint). *Applied:* `tenant.ts`.

**L-047 A guide is a test.** Commands in the self-hosting guide are marked and run in CI against the built CLI, in
order, in one shell. It found a setting name the server rejects (`LB_` names are checked at start-up, so even a guide
variable must not use the prefix) and made the right order of key rotation explicit: the running server must be
restarted with both keys before the re-seal. *Applied:* `scripts/check-self-hosting.ts`.

**L-048 Redaction is the last line, not the first.** The logger masks secret-looking field names and common token
shapes, but it cannot know every secret format (it knows our own device tokens and sealed values, not every secret format). The rule is to
never hand a secret to the logger, and the tests scan every log line of a full run for keys and tokens. *Applied:*
`redact.ts`, `isolation.test.ts`.

## Cloudflare Worker (phase 4)

**L-060 Measure on the platform, and expect a multiple of the local figure.** The Node benchmark said 2.5 to 3.3 ms for an
MCP request; workerd took 8 to 10 ms, three times as much, and a boot took 30 to 150 ms. A local benchmark is a regression
meter, not a forecast. Use `wrangler tail --format json` (`cpuTime`) or the analytics quantiles before promising a plan.
*Applied:* ADR-0016 staging results, `docs/dev/testing.md`.

**L-061 A platform limit can be soft, so read what the docs say about enforcement.** Free's 10 ms CPU did not stop a
single one of 504 requests that were over it at the median or at boot; the docs say isolates get some flexibility and a
Worker that is over consistently is stopped. Design to the number, not to what you got away with. *Applied:* the guide
calls Free a plan for trying out.

**L-062 Placeholders that look like values get used.** The template's Rate Limiting namespace ids (1001 to 1004) were
already taken by another Worker in the test account, and two Workers sharing an id share counters without any error. A
setup script must generate what must be unique per account. *Applied:* `defaultRateLimitBase` in `cf:setup`.

**L-063 Run the setup script against the real thing before calling it done.** Fakes had been told what wrangler says;
the real wrangler said something else for a missing Worker (`Worker "x" not found.`), exited non-zero after uploading when
the account's cron limit was reached, and coloured its output. Tests with a fake runner cannot find those. *Applied:*
three fixes in `scripts/cf-setup.ts`, `--no-cron`.

**L-064 Account-wide quotas bite the second deploy.** The Free plan allows 5 cron triggers for the whole account; a
Worker that needs one cannot be deployed beside four others that use theirs, and the upload still happens. Say which
account-wide limits the Worker uses (cron triggers, Durable Object requests, D1 rows written) and give a way out.

**L-065 Deleting a secret is eventually consistent.** For a few seconds after the bootstrap secret was removed an old
isolate still answered the endpoint (`409`); then it was gone (`401`). Treat "closed" as "closed within seconds", and
say so.

**L-066 Count the whole invocation, not the part you wrote.** The D1 limit of 50 queries is per invocation and shared by
authentication, access, audit and quota, which is why the upstream ceiling is 30 and not the platform's 50 subrequests. The
arithmetic lives in code and a test keeps it true. Confirm the platform's own number at the source: the answer (50 on Free,
1 000 on Paid) was on a limits page, and the subrequest page's "1 000" was about something else.

**L-067 Compare modes with each other, not with an unrelated baseline.** The limiter latency script subtracted `/healthz`
from `tools/list`, which measures D1 round trips (about 450 ms) and not the limiter; the useful number was the
difference between the two limiter modes (about 155 ms). *Applied:* `scripts/worker-limiter-latency.ts` says so.

**L-068 Profile before optimising, and expect less than the profile says.** The suspect (building the MCP server for each
request) was a quarter of the Node time and more than half of that was zod schemas built for a feature the request did not
use. Removing both cut Node CPU by a fifth but the platform by a tenth: the rest is the SDK, web objects and WebCrypto, which
a server cannot cache away. Do the cheap structural wins, measure on the platform, and let a cap (here Free's call budget of
8) carry what optimisation cannot. *Applied:* `callOnly` and `completion` in `buildMcpServer`.

## Identity and admin panel (phase 5)

**L-070 A form test that posts its own field names proves nothing about the page.** Unit tests posted `_csrf` to the
sign-in routes while the rendered pages sent `form_token`, so every setup, token sign-in and re-authentication form would
have been refused in a real browser. The browser suite found it on its first run. *Applied:* E2E specs drive the rendered
forms; panel tests in `http-app` render the real admin-ui pages instead of a stub.

**L-071 Server-side JSX does not run where sources run.** Node strips types but cannot load `.tsx`, so importing the panel
eagerly broke every script and test that runs sources with `--conditions=source`. Loading the panel on the first sign-in or
panel request fixed that, and keeps MCP requests on the Worker from paying for the panel. *Applied:* `loadUi` in
`http-app/src/identity.ts`.

**L-072 Count queries per page, not per route.** One panel page may call several admin API routes in process, and on the
Worker they all share the invocation's 50 D1 queries. A route that loads access once per grant, or scope names once per
workspace, is fine alone and too expensive inside a page. *Applied:* query-count tests for the heaviest pages and routes.

**L-073 Every way to become someone needs the same freshness.** The re-authentication list covered roles and tokens but not
"create a user with this email" or "change an email"; with sign-in binding by email, those were a quiet way for a stale admin
session to mint a durable identity. Review the list against every path that ends in a binding. *Applied:* ADR-0017
amendments.

**L-074 A rate limit read before the work and written after it is a suggestion.** "Once every 10 seconds" checked
`checked_at` and wrote it after the probe, so parallel requests and other routes that also probed all passed. Claim the slot
atomically first. *Applied:* conditional update before every personal-scope probe.

**L-075 Parallel agents need a contract and reserved numbers.** Wave 2 of phase 5 ran four builders at once; what kept the
merges small was an ADR written first, interface signatures given to both sides, and migration versions reserved per
branch. The conflicts that remained were in shared tables (task index, threat-model row numbers, a required new field).

**L-076 A write to a "replace the whole list" API is a read-modify-write you must build yourself.** The admin API has no
version check and answers `OK` whatever happened. *Applied:* a hash of the list at the proposal, a second read before the
write, a single attempt, and a read-back that decides between applied, failed and unknown.

**L-077 Probe a write API before designing for it.** The probe showed that an anchor does not make a synonym group one-way,
that ids we send are kept, and that defaults are filled in. The first corrected a shipped reading tool; the others decided how
the read-back compares. *Applied:* `synonym-kind.ts`, `sameItem`.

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

**L-105 One feature, three API kinds.** Catalog Service, the storefront search endpoint and Commerce Optimizer
overlap but differ in fields, headers and what they can answer at all. Make the kind part of each document's
contract (the schema test), refuse unsupported tools before any request, and say why. *Applied:*
`schema-contract.test.ts`, `requireCategoryApi`, the optimizer refusals.

**L-106 A field in the schema is not a field that answers.** `visibility` passes validation, then fails for every
product at run time, and a check built on it was always "unknown". The fake returned it, so no test noticed. Make the
fake as poor as the service, and read tool results from a real data space, not only their shape. *Applied:*
`scan_listing_quality` filters on visibility; the fake listing leaves it out.

**L-107 A path does not name one category.** Two categories can share a URL path. Show the id beside the path, and
compare a path filter with all buckets of that path together. *Applied:* `facetRows`, `diagnose_facet`,
`resolveInTree`.

**L-108 The same field name can hold two kinds of path.** In the admin API `path` is an id path (`1/2/10`) and `urlPath`
is the storefront one. The fake used one value for both, so reading a rule by URL path and browsing by id path both
passed the tests and both failed on a real store. Give two fields different values in a fake whenever they can differ.
*Applied:* `findRulePath`, the `category-rule` target, `FakeAdmin`.
