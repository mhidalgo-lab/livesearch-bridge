---
"livesearch-bridge": minor
---

Add team server management: `livesearch-bridge admin` (init, users, tokens, credentials, scopes, workspaces, grants, audit) against a local database or a remote server, `livesearch-bridge rotate-keys`, and the `/admin/v1` REST API with an OpenAPI document. Storefront keys are checked with one minimal search when saved and on demand, and are only ever read from a hidden prompt or stdin.
