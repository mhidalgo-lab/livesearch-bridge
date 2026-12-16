---
'livesearch-bridge': minor
---

Browser sign-in for the team server and the Worker. Set `LB_PUBLIC_URL` and a provider (Google, GitHub, Cloudflare
Access or one generic OpenID Connect provider) and people can sign in at `/auth/login`; nothing changes while they are
unset. The first owner binds a provider account with a one-time setup code (`livesearch-bridge admin setup-code`, also
printed by `admin init` and by the Worker bootstrap; typed into `/auth/setup`, never in a URL). Sessions are
`HttpOnly` cookies with 30 minute idle and 12 hour absolute limits, at most 5 per user, CSRF protection on every form
and a recent sign-in for sensitive actions (`403 LB_ADMIN_REAUTH_REQUIRED` on the admin API). New admin API routes list
and end sessions and identities, create setup codes and serve `/me/sessions`. New settings: `LB_PUBLIC_URL`,
`LB_GOOGLE_*`, `LB_GITHUB_*`, `LB_CF_ACCESS_*`, `LB_OIDC_*`, `LB_LOGIN_ALLOW_EMAILS`, `LB_LOGIN_ALLOW_DOMAINS`,
`LB_LOGIN_AUTO_PROVISION`, `LB_PANEL_TOKEN_SIGNIN`, `LB_SESSION_IDLE_MINUTES` and `LB_SESSION_MAX_HOURS`.
The database migrates to schema version 5.
