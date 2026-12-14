---
'livesearch-bridge': minor
---

Configuration checks from the phase 2 review. **Behaviour change:** with environment variables, an unset or empty
`LB_API_KEY` or `LB_ENVIRONMENT_ID` now starts the server in setup mode (one tool that names what is missing) instead
of a server whose every call fails with HTTP 403. An API key must be 8 to 512 visible ASCII characters. `LB_CACHE`
accepts any letter case. With `LB_CONFIG`, the env-only scope settings (`LB_CUSTOMER_GROUP_NAMES`, `LB_STOREFRONT_*`,
`LB_OPTIMIZER_*`) are refused instead of silently ignored. Network errors are logged by error name only.
