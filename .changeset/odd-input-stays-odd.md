---
'livesearch-bridge': patch
---

Hardening from property-based tests of every parser. Text from the catalog is cleaned inside nested JSON values too and is always well-formed Unicode. A malformed cursor, a half character in a search phrase and an empty synonym term no longer end in an internal
error. A YAML error in `LB_CONFIG` names the line and the problem without quoting the file. Storefront path patterns with
an encoded dot segment (`%2e`) are refused at startup. Log redaction also covers OAuth tokens, setup codes, webhook
secrets and `Basic` credentials.
