---
id: P3-10
title: CLI management commands
status: todo
depends: [P3-09]
adr: ADR-0004
---

# P3-10: CLI management commands

`livesearch-bridge admin ...` against a local database or a remote server.

## Acceptance

- [ ] Create and test credentials and scopes (the test runs the `whoami` probe)
- [ ] Grant, token and user commands; JSON output for scripts
- [ ] Never takes a secret as a command-line argument: prompt or stdin only
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
