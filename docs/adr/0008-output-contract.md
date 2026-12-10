# ADR-0008: Output contract and untrusted-data envelope

- Status: accepted
- Date: 2026-12-10

## Context

Tool results carry text from catalog editors and feeds into a model's context. Models also need predictable,
compact output.

## Decision

- Every result has: a one-line summary (ours), optional notes (ours), and data blocks. Upstream text appears only
  inside `<untrusted-data id="<16 hex>" source="…">…</untrusted-data id="…">`, with a random id per result;
  look-alike markers inside the data are neutralised.
- Data blocks render as `auto` (table for rows, otherwise JSON), `table`, `csv` (formula-neutralised) or `json`, with
  caps on rows, cell length and total size, and a note for every cut.
- `structuredContent` carries the machine-readable result; `_meta["livesearch-bridge/result"]` carries counts and
  truncation.
- Errors: `isError: true`, text starting `LB_<CODE>: `, a hint, `_meta["livesearch-bridge/error"]` with the code and
  fault class. Upstream error text goes only into `details`, enveloped.

## Consequences

Hostile-text tests cover every tool. Summaries can never quote product text.
