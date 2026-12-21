---
id: P7-09
title: Admin deep links
status: done
depends: [P7-04]
adr: ADR-0011
---

# P7-09: Admin deep links

Links to the admin pages of a rule, synonym or facet when `admin_url` is configured for the scope.

## Acceptance

- [x] Built by us from configured values only
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Note: `adminUrl` per scope (`LB_ADMIN_URL` on stdio, the scope form and API on the team server). Page links appear in
notes and `structured.links`; search rules also get a per-record link in structured content, with the id encoded as
one path segment. The admin page paths are to-verify (`docs/RESEARCH.md`, "Admin deep links"); THREAT_MODEL T59.
