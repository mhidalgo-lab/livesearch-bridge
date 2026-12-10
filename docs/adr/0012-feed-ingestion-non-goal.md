# ADR-0012: Feed ingestion is a non-goal

- Status: accepted
- Date: 2026-12-10

## Context

Live Search data comes from the commerce backend through an export pipeline. A tool could try to push or repair
catalog data directly.

## Decision

livesearch-bridge will not ingest, export, transform or re-sync catalog feeds, and will not call the data
ingestion APIs. It reads what the services serve and explains it; fixes happen in the commerce backend.

## Consequences

Diagnoses point at the likely cause (visibility, stock, category, sync) and leave the fix to people and their tools.
