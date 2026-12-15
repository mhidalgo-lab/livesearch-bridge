---
"livesearch-bridge": minor
---

Add team server management: `livesearch-bridge admin` (init, users, tokens, credentials, scopes, workspaces, grants, audit) against a local database or a remote server, `livesearch-bridge rotate-keys`, and the `/admin/v1` REST API with an OpenAPI document. Device tokens carry a scope: `mcp` tokens (agent configurations) reach `/mcp` only, `admin` tokens (owners and admins; `LB_ADMIN_TOKEN`) reach `/admin` only, and `admin init` prints one of each. Only owners and admins create tokens, the last-owner guard is atomic, `rotate-keys` verifies with a full scan before saying the old key can go, and a Commerce scope must reference a credential. Storefront keys are checked with one minimal search when saved and on demand, and are only ever read from a hidden prompt or stdin.
