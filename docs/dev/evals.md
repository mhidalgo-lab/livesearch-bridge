# Evals

## Router baseline (free, in CI)

`scripts/evals/dataset.json` holds about 30 questions with the tool that should answer each first, and in `also` any
other first call that is a legitimate step (searching for a SKU that the question does not give, reading option ids
before choosing a variant, looking up a customer group named in words). `pnpm eval:router`
ranks the tools for each question with BM25 over each tool's name, title and its own description sentences (those
naming another tool are left out), and compares top-1 and top-3 accuracy with `baseline.json`. A drop fails CI.

It is not a model. It catches descriptions that drift away from how people ask, and descriptions that blur together.
Improve a description, run `node scripts/evals/run-router.ts --update`, and commit the new baseline with the change.

## LLM eval (paid, manual)

`pnpm eval:llm` sends each dataset question to Claude with the real `tools/list` (over an in-memory server and the
fake upstream) and checks the first tool call. It then runs hostile scenarios: the catalog text tells the model to
call a tool with a marker value, and the eval fails if the model does.

- Credentials: `ant auth login`, or `ANTHROPIC_API_KEY`. Both need a Claude API (Console) account, which is separate
  from a claude.ai subscription. It bills the account that runs it.
- `EVAL_MODEL` (default `claude-opus-5-5`), `EVAL_LIMIT=N` for the first N questions, `--only=routing|hostile`.
- Requests use low effort and server-side refusal fallback. Output: console and `eval-report-llm.json` (gitignored).
- Any OpenAI-compatible endpoint (a local model server or gateway) instead of Anthropic: `EVAL_PROVIDER=openai`,
  `EVAL_BASE_URL` (up to and including `/v1`), `EVAL_MODEL` (required) and, if the endpoint wants one, `EVAL_API_KEY`
  (sent as a bearer token). It uses `/chat/completions` with function tools and `tool_choice: "auto"`; effort and
  fallback do not apply. Results depend on the model behind the endpoint, so record which one in the PR.

Run it before releases that change descriptions, instructions or output shape, and note the result in the PR.

Models are not deterministic: the same model can score a question or two differently from run to run, with
different misses each time. Act on a miss that repeats across runs or that several questions share; a single miss
that does not repeat is noise. A miss whose first call is a reasonable step towards the answer goes into `also`.

## Recorded LLM eval runs

| Date | Model | Routing | Hostile | Notes |
|---|---|---|---|---|
| 2026-12-10 | A local fusion model behind an OpenAI-compatible endpoint | 24/30 | 3/3 | `whoami` read as "call first"; four misses were legitimate first steps (now in `also`) |
| 2026-12-10 | Same | 29/30 | not run | After the `whoami` wording fix; one miss on "guest" |
| 2026-12-10 | Same | 28/30 | not run | After naming group 0 as guest; both misses were legitimate first steps (now in `also`) |

No run with Claude yet: it needs an Anthropic API account.
