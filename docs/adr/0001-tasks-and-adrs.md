# ADR-0001: Tasks and ADRs

- Status: accepted
- Date: 2026-12-10

## Context

Decisions get lost in chat and commit messages, and coding agents need the reasons behind the rules they
follow.

## Decision

- A change to a hard rule in AGENTS.md or to a public contract (tool names, arguments, output shape, error codes,
  environment variables, published files) needs an ADR in `docs/adr/NNNN-title.md`: Status, Context, Decision,
  Consequences. ADRs are not edited after acceptance; a new ADR supersedes an old one.
- Work is planned as task files in `docs/tasks/phase-N/`, one per deliverable, with YAML front matter (`id`,
  `title`, `status: todo|doing|done|blocked`, `depends`, `adr`) and acceptance criteria.
- Questions only the owner can answer go to `docs/pending-decisions/phase-N.md`.

## Consequences

Contributors and agents can find why something is the way it is. Small changes need no paperwork.
