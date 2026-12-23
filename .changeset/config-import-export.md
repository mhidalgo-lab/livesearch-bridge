---
'livesearch-bridge': minor
---

`admin scopes export` and `admin scopes import` move scopes between a YAML file, `serve` and a Worker. Keys leave only
from the local database, in a bundle encrypted with a passphrase; a server never returns one. Imports are all or
nothing, refuse existing names without `--replace`, and never allow writes (ADR-0026).
