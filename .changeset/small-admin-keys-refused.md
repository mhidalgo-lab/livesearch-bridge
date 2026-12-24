---
'livesearch-bridge': patch
---

Security: an RSA admin private key of fewer than 2048 bits is refused, with a message that says so, at start on stdio and
when it is stored, imported or used on a team server. Create a new Services Connector key pair if yours is smaller.
