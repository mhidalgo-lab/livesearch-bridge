# Tool conventions

Rules for every tool in `packages/core/src/tools`. The catalogue tests (`catalogue.test.ts`) enforce most of them.

## Naming and grouping

- `verb_noun` in snake_case: `search_products`, `get_product`, `list_search_attributes`, `diagnose_…`, `compare_…`.
- Title: at most 40 characters, sentence case.
- Group: `core` (whoami), `search`, `catalog`, `diagnostics`. `admin` and `writes` are reserved (ADR-0006, ADR-0010).
- Kind: `read`. Annotations are derived (`readOnlyHint: true`, `openWorldHint: true`).

## Descriptions

At most 600 characters, in this order:

1. Purpose first, starting with a verb ("Run…", "List…", "Explain…").
2. What it returns, in a few words.
3. The confusable neighbour by name ("Use get_facets for facet counts only").
4. `Paged: pass nextCursor back as cursor.` or `Not paged.`
5. For cost 5 or more: `Cold call: up to N Live Search requests.`

Use the words users type (missing, hidden, filter, sizes) and keep descriptions distinct: the overlap test fails
when two descriptions share too many words. Run `pnpm eval:router` after changing one.

## Arguments

- Only names from `ARGUMENT_VOCABULARY` (`tools/common.ts`) at the top level: `phrase`, `category_path`, `filters`,
  `sort`, `limit`, `cursor`, `scope`, `customer_group`, `sku`, `format`, `include_facets`, `kind`, `contains`,
  `option_ids`, `refine`, `compare`… Add to the vocabulary deliberately.
- Describe every argument with an example. Defaults are stated in the schema.
- Never an argument that carries a secret, a URL or GraphQL text.

## Behaviour

- Resolve the scope with `ctx.scopes` and `customer_group`; name the scope in the summary.
- Every upstream request goes through `queryLiveSearch` with a document from `livesearch/documents.ts`.
- Declare `cost` as the worst case; the tools test measures it.
- Validate filter and sort attributes against attribute metadata before searching, with a "did you mean" hint.

## Output

Return through `shapeResult`: `summary` (one line, ours), `notes` (ours), `blocks` (upstream data, enveloped),
`structured` (for `structuredContent`), `meta`. Never put upstream text in `summary` or `notes`. Say when output was
cut, when data was partial, and when a check could not be made.

## Errors

Throw `LbError` with a code from `errors.ts`, a message that does not quote user input or upstream text, and a hint
that names the next step (often another tool). Upstream text goes into `details` only.

## Checklist for a new tool

- [ ] definition, registered in `tools/index.ts`
- [ ] behaviour tests against `FakeLiveSearch` (extend the synthetic catalog if needed)
- [ ] a case in `hostile.test.ts`
- [ ] router eval cases in `scripts/evals/dataset.json`, baseline updated if it improves
- [ ] `pnpm docs:tools`
- [ ] a line in the plugin's workflows skill and the README table
- [ ] changeset
