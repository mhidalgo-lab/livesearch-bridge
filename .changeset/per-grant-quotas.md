---
'livesearch-bridge': minor
---

Team server: a grant can carry its own daily upstream-request quota, next to the workspace's. Usage is shown per person:
everybody sees their own, owners and administrators everyone's (panel, `GET /admin/v1/usage/users`, `admin usage`).
`whoami` shows the grant quota. Database migration 11 (ADR-0026).
