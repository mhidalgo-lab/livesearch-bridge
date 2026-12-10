# ADR-0003: License and DCO

- Status: accepted
- Date: 2026-12-10

## Context

An open-source integration that companies may run internally needs a permissive license with a patent grant,
and contributions need clear provenance.

## Decision

Apache-2.0 for all code. Contributions are accepted under the Developer Certificate of Origin (`Signed-off-by`
trailer, checked in CI) instead of a CLA. Every source file carries `SPDX-License-Identifier: Apache-2.0`
(`scripts/check-spdx.ts`). A `NOTICE` file carries the trademark disclaimer.

## Consequences

No CLA bot; contributors sign off each commit.
