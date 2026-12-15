---
id: P4-06
title: Worker test suite
status: done
depends: [P4-02]
adr: ADR-0004
---

# P4-06: Worker test suite

Run the HTTP and storage suites in workerd in CI.

## Acceptance

- [x] Same authorization and isolation tests as P3-14 (the matrix files take a `Target`; the Worker runs every generated case; also the pass-through cases)
- [x] Tests, docs and changeset (no changeset: private package and test code) as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk (no new risk)
