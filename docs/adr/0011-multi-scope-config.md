# ADR-0011: Multi-scope configuration

- Status: accepted
- Date: 2026-12-10

## Context

Real stores have several websites, store views and customer groups (B2C guests, B2B buyers). Many questions
are comparisons between them.

## Decision

- A scope = environment id, environment type, API kind, website, store (group), store view, customer group and key.
- Environment mode builds one scope, `default`, from `LB_*` variables with storefront defaults (`base`,
  `main_website_store`, `default`, group `0`).
- `LB_CONFIG` points at YAML with `defaults`, named `scopes` and `defaultScope`; keys only as `${ENV}` references.
- Tools take `scope` (a configured name) and `customer_group` (a one-call override). Every result names its scope.
  Unknown `LB_*` variables are rejected to catch typos.

## Consequences

Scope names are ours and safe to show; codes and ids are shown by `whoami` only.
