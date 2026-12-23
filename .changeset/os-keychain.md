---
'livesearch-bridge': minor
---

stdio can read the storefront and admin API keys from the OS keychain (`LB_API_KEY_KEYCHAIN`,
`LB_ADMIN_API_KEY_KEYCHAIN`, or `apiKeyKeychain` in `LB_CONFIG`), with `secret-tool`, `security` or Windows PowerShell,
falling back to the environment. `doctor` says where each key came from.
