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
| T7 | **Cross-scope confusion.** An answer for one store view or customer group is reported as another's. | Every result states its scope; cursors are bound to tool, scope and query; caches are keyed by scope. | `paging.test.ts`, `tools.test.ts` |
| T8 | **Supply chain.** A compromised dependency or action. | Exact pins, pnpm `minimumReleaseAge` and trust policy, SHA-pinned actions, CodeQL, gitleaks, audit, provenance on publish. | CI |
| T9 | **Writes by accident.** A tool changes the catalog. | No mutations in v1; registry refuses write kinds and the `admin`/`writes` groups; the live suite uses a fetch that only allows queries. | `catalogue.test.ts`, `scripts.test.ts` |
| T10 | **Key leakage through `doctor` reading client config files.** The files it inspects (`.mcp.json`, `~/.claude.json`, Claude Desktop, Cursor, VS Code) can hold a real key. | Read-only, fixed list of paths, files over 1 MB skipped; output is limited to the client, the path, the entry name, "set" or "not set" per setting and version numbers: no value, prefix or raw file text is printed, and unparseable files are reported without their content; no network use and nothing is sent anywhere. | `doctor-clients.test.ts` |
