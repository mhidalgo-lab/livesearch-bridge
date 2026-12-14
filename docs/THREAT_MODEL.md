# Threat model

Scope: the stdio server (phase 1). Serve and Worker add their own section when built.

**Assets:** the storefront API key (and, later, admin credentials); the user's MCP session (an assistant acting on
instructions); the user's machine and network; the Live Search quota of the store.

**Trust boundaries:** MCP client ↔ server (tool arguments come from a model and may be attacker-influenced);
server ↔ Live Search (responses carry text written by catalog editors, feeds and integrations).

| Id | Threat | Mitigations | Tests |
|---|---|---|---|
| T1 | **Prompt injection through catalog text.** A product name, description, attribute value or facet label tells the assistant to do something. | Every upstream string is rendered inside `<untrusted-data id="…">` with a random id per result; look-alike markers in the text are neutralised; summaries and notes never contain upstream text; error messages from upstream are sanitised and enveloped; server instructions and the conduct skill tell the assistant that envelope content is data. | `hostile.test.ts` (every tool), `output.test.ts`, `pnpm eval:llm` hostile scenarios |
| T2 | **Key leakage.** The key appears in logs, tool output, errors, snippets or crash output. | `Secret` wrapper (`hint()` shows the last 4); redaction in the logger; config accepts YAML keys only as `${ENV}` references; tool arguments refuse secret-like names; snippets use placeholders. | `config.test.ts`, `stdio.e2e.test.ts` (stderr), `snippets.test.ts`, `whoami` test |
| T3 | **SSRF / request redirection.** Configuration or arguments make the server call another host. | Endpoints come from a fixed allowlist chosen by `LB_ENVIRONMENT` and `LB_API`; no URL argument exists; redirects are not followed; `LB_TEST_ENDPOINT` must be loopback. | `config.test.ts`, `client.test.ts` |
| T4 | **Cost and quota blow-up.** A model loops over expensive calls, or one call fans out. | Per-call budget (`LB_CALL_BUDGET`) and declared costs; tools above the budget are hidden; retries only on 429/5xx with a cap and full jitter; per-credential concurrency limit; page and output caps. | `tools.test.ts` (cost), `client.test.ts` (retries) |
| T5 | **Oversized or malformed responses.** Memory exhaustion or parser confusion. | Byte cap before parsing; per-facet and per-row caps; HTML converted to text with bounds. | `client.test.ts`, `output.test.ts` |
| T6 | **GraphQL injection.** Argument text changes the query. | Documents are static named queries; all values are variables; `defineDocument` refuses string literals, mutations and subscriptions. | `document.test.ts` |
| T7 | **Cross-scope confusion.** An answer for one store view or customer group is reported as another's, for example from the response cache. | Every result states its scope; cursors are bound to tool, scope and query; the response cache is keyed by document, credential id, a SHA-256 fingerprint of the key, the full scope fingerprint (customer group included), the endpoint and the variables, stores completed responses only (never errors or in-flight requests), and expires them after 30 s (searches) or 10 min (metadata, categories); `LB_CACHE=off` turns it off. | `paging.test.ts`, `tools.test.ts`, `categories.test.ts` |
| T7a | **Category names as input.** A name in `category_path` matches several categories, or catalog text in category names reaches the agent. | Names resolve against the tree of the caller's own scope and group; several matches give `LB_AMBIGUOUS` with the candidates inside the envelope; the resolved path is shown in a data block, never in a note. The tree is capped at 12 MiB and 50 000 rows before shaping. | `categories.test.ts`, `hostile.test.ts` |
| T8 | **Supply chain.** A compromised dependency or action. | Exact pins, pnpm `minimumReleaseAge` and trust policy, SHA-pinned actions, CodeQL, gitleaks, audit, provenance on publish. | CI |
| T9 | **Writes by accident.** A tool changes the catalog. | No mutations in v1; registry refuses write kinds and the `admin`/`writes` groups; the live suite uses a fetch that only allows queries. | `catalogue.test.ts`, `scripts.test.ts` |
