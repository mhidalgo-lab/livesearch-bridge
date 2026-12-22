---
'livesearch-bridge': minor
---

Team server: people who hold the `admin` or `writes` group are managed by owners only. An administrator could create an
access token for such a person, or change their email or sign-in, and so read admin data as them. Administrators can still
disable them and revoke their tokens. A token issued from now on by somebody who is neither its user nor an owner does not
carry these groups.
