---
'livesearch-bridge': minor
---

Sign-in hardening: a token sign-in session ends with its token, anonymous sign-in requests are rate limited before
anything is written, re-authentication fails closed without proof of freshness, and a Cloudflare Access session keeps the
assertion's age. `admin export` and `import` now carry sign-in identities (older bundles still import). Dead sessions,
login transactions, setup codes and daily usage rows are purged by the scheduled job and by `serve`. The Worker accepts
the `LB_PUBLIC_URL` host next to `LB_ALLOWED_HOSTS`.
