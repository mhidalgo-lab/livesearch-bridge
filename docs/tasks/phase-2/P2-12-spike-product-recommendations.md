---
id: P2-12
title: Spike: product recommendations
status: doing
depends: [P0-02]
adr: ADR-0006
---

# P2-12: Spike: product recommendations

Check whether recommendation units can be read with the storefront key, and whether a read-only tool would answer questions people ask ("why does this product show these recommendations?").

## Acceptance

- [x] Public facts in RESEARCH.md, tagged
- [ ] Decision recorded in `pending-decisions/phase-2-plus.md`: build a `get_recommendations` tool or not
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Result

Docs only: no code, so no tests or changeset. THREAT_MODEL.md is not changed: nothing ships.

- Facts: `docs/RESEARCH.md`, section "Product recommendations", including the argument and return types of
  `recommendations` and `recommendationsByUnitIds` from our introspection snapshot.
- Recommendation: row 8 of `pending-decisions/phase-2-plus.md`. Build `get_recommendations` for unit ids and
  `currentSku`/`cartSkus` only; leave out the shopper history inputs; check once on a sandbox that the storefront
  key can read a unit.

Status stays `doing`: the second item asks for a recorded decision, and the Decision column of row 8 is `pending`
until the owner answers.
