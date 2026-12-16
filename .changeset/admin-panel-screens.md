---
'livesearch-bridge': minor
---

Admin panel screens for owners and admins at `/admin`: credentials, scopes (with a "Test scope" button and a form that
explains the store, store view and customer group codes), workspaces with their grants, users (roles, sessions,
sign-in identities, setup codes) and device tokens. Lists are paged by keyset. New admin API: `POST
/admin/v1/scopes/{id}/test` runs the whoami probe, `GET /admin/v1/tokens` lists tokens of all users, and the list
routes for users, credentials, scopes, workspaces and grants take `limit` and `cursor` and answer `next` and `prev`
(without them the full list is returned as before). Deleting a user now needs a recent sign-in when done from the panel.
