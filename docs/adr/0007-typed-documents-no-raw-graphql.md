# ADR-0007: Typed GraphQL documents; no raw GraphQL tool

- Status: accepted
- Date: 2026-12-10

## Context

A generic "run this GraphQL" tool is flexible but lets a model (or injected text) craft arbitrary queries,
including expensive ones, and makes output shaping impossible.

## Decision

- Every request uses a document declared with `defineDocument`: one named query, no string literals (values are
  variables), no mutations, no subscriptions, unique names. Documents carry their data and variable types.
- There is no tool that accepts GraphQL text. New questions get new tools or new arguments.
- Uncertain schema fields are isolated in `livesearch/documents.ts` and checked against an introspection snapshot
  once one exists (spike 1).

## Consequences

Adding capability means writing a tool, with tests and a description: slower, but every call is bounded and shaped.
