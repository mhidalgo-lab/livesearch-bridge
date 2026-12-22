# ADR-0010: Read-only v1; writes as an opt-in later phase

- Status: accepted; the write phase is designed in [ADR-0021](0021-write-pipeline.md)
- Date: 2026-12-10

## Context

Teams want to manage synonyms and rules from an assistant, but a wrong write changes what every shopper sees.

## Decision

- v1 is read-only: tools are `kind: 'read'`, annotated `readOnlyHint`, and the registry refuses other kinds and
  the `admin`/`writes` groups.
- Writes (phase 6) will be a separate group, off by default, needing an admin-write credential and a pipeline:
  preview (what changes, for which scope), diff against current state, explicit human approval outside the model
  (client elicitation or a web approval), audit log, and an undo path where the API allows it.

## Consequences

No write code exists until the pipeline is designed and approved in its own ADR.
