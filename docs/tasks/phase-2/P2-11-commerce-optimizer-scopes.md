---
id: P2-11
title: Commerce Optimizer scopes
status: todo
depends: [P2-10]
adr: ADR-0011
---

# P2-11: Commerce Optimizer scopes

Only if the ADR from P2-10 accepts it: let a scope target a catalog view.

## Acceptance

- [ ] New API kind and scope fields in env and YAML config; hosts added to `livesearch/endpoints.ts`
- [ ] Fake extended; every storefront tool either supports the kind or refuses it with a clear error
- [ ] `whoami` and `doctor` report the kind; configuration guide updated; changeset added
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
