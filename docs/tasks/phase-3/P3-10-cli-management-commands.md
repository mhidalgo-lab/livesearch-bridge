---
id: P3-10
title: CLI management commands
status: done
depends: [P3-09]
adr: ADR-0004
---

# P3-10: CLI management commands

`livesearch-bridge admin ...` against a local database or a remote server.

## Acceptance

- [x] Create and test credentials and scopes (the test runs the `whoami` probe)
- [x] Grant, token and user commands; JSON output for scripts
- [x] Never takes a secret as a command-line argument: prompt or stdin only
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
