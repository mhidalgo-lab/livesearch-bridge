---
id: P0-03
title: Schema snapshot and document contract test
status: todo
depends: [P0-02]
adr: ADR-0007
---

# P0-03: Schema snapshot and document contract test

## Acceptance

- [ ] If introspection is allowed: `pnpm schema:snapshot` committed under scripts/fixtures
- [ ] A test validates every `defineDocument` against the snapshot
- [ ] If not allowed: a hand-written SDL subset with a note that drift is unchecked
