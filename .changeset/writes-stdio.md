---
'livesearch-bridge': minor
---

Opt-in writes on stdio (ADR-0021): the `writes` group proposes changes to synonyms and merchandising rules, and a
person approves each one through an MCP elicitation. A client without elicitation only gets a preview.

- **Four switches, all off by default:** `writes` in `LB_GROUPS`, the admin key pair, `LB_ADMIN_WRITES=on` (or
  `writes: true` in a scope's `admin` block) and `LB_WRITES=on`. With only some of them, a startup warning names the
  missing ones.
- **New settings:** `LB_WRITES`, `LB_ADMIN_WRITES`, `LB_WRITES_PER_HOUR` (default 30) and `LB_WRITES_DB`. Changes are
  kept for 90 days in a local SQLite file under your state directory (directory 0700, file 0600), so they can be
  listed and undone.
- **doctor** reports the switches and the change store.

See `docs/guide/writes.md`.
