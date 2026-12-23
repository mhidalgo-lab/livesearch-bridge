---
'livesearch-bridge': minor
---

Without credentials, stdio now lists every tool, prompt and resource your settings select, so clients and registries can
inspect the server; each call answers `LB_CONFIG_MISSING` with what to set, and nothing is sent. Before, only `whoami`
was listed. A malformed setting now stops the start even when a credential is missing.
