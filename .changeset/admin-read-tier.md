---
'livesearch-bridge': minor
---

New opt-in `admin` tool group: read-only tools over the Live Search admin API (ADR-0020). They use the store's
Services Connector key pair, an API key and an RSA private key in PKCS#8 form, to sign each request with a
short-lived JWT. The key pair can write and can reach every data space of its Commerce project, so the bridge
enforces the limits itself: it sends queries only, and the environment id comes from configuration, never from a tool
argument.

- **stdio:** set `LB_ADMIN_API_KEY`, `LB_ADMIN_PRIVATE_KEY_FILE` and `LB_ADMIN_GATEWAY` (`production` or `sandbox`),
  or `admin: { apiKey, privateKeyFile, gateway }` per scope in a config file, and add `admin` to `LB_GROUPS`.
- **Team server:** a new credential kind, `admin-key-pair`, sealed like storefront keys. Only an owner can store,
  replace, delete or attach it, or enable the `admin` group on a workspace. It is refused in pass-through
  workspaces and member personal scopes, and every change is audited. Storage migration 9 adds it.
- **whoami** reports whether each scope has an admin credential and its gateway, and names the admin tools a caller
  does not get and why.

See `docs/guide/admin-tools.md`.
