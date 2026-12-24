---
id: P10-10
title: Resource reads in the audit log and usage
status: todo
depends: [P3-08]
adr: ADR-0015
---

# P10-10: Resource reads in the audit log and usage

Found by the phase 10 security audit. A `resources/read` of the attributes or categories of a scope can call the upstream.
It is held to the rate limit (each read of a batch counts), the call budget and the daily quota, but it writes no audit
row, and in a workspace without a daily quota its upstream requests are not in the usage figures.

## Acceptance

- [ ] A resource read writes one audit row (resource name and scope, never a caller-chosen string) and counts in usage
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
