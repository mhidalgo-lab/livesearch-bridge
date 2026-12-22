---
'livesearch-bridge': minor
---

Team server: people who hold the `admin` or `writes` group are managed by owners only. An administrator could create an
access token for such a person, or change their email or sign-in, and so read admin data as them. Administrators can still
disable them and revoke their tokens. A token issued from now on by somebody who is neither its user nor an owner does not
carry these groups.

- **When a grant first gives a person `admin` or `writes`,** their sessions, connected apps, linked sign-ins and tokens
  issued by others (or before this version) end. They sign in again with the email the owner sees on the grant screen.
- **Unlinking a sign-in** now ends the sessions it opened.
- **After upgrading:** tokens of people who already hold `admin` keep working, whoever issued them, because earlier
  versions did not record it. If an administrator who is not an owner may have issued one, revoke it.
