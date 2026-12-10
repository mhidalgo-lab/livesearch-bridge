# Evals

## Router baseline (free, in CI)

`scripts/evals/dataset.json` holds about 30 questions with the tool that should answer each first. `pnpm eval:router`
ranks the tools for each question with BM25 over each tool's name, title and its own description sentences (those
naming another tool are left out), and compares top-1 and top-3 accuracy with `baseline.json`. A drop fails CI.

It is not a model. It catches descriptions that drift away from how people ask, and descriptions that blur together.
Improve a description, run `node scripts/evals/run-router.ts --update`, and commit the new baseline with the change.

## LLM eval (paid, manual)

`pnpm eval:llm` sends each dataset question to Claude with the real `tools/list` (over an in-memory server and the
fake upstream) and checks the first tool call. It then runs hostile scenarios: the catalog text tells the model to
call a tool with a marker value, and the eval fails if the model does.

- Credentials: `ant auth login`, or `ANTHROPIC_API_KEY`. It bills the account that runs it.
- `EVAL_MODEL` (default `claude-opus-5-5`), `EVAL_LIMIT=N` for the first N questions, `--only=routing|hostile`.
- Requests use low effort and server-side refusal fallback. Output: console and `eval-report-llm.json` (gitignored).

Run it before releases that change descriptions, instructions or output shape, and note the result in the PR.
