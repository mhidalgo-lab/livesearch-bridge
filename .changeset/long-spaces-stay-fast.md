---
'livesearch-bridge': patch
---

Security: a very long run of spaces in a catalog value no longer slows the server down (the formatting took quadratic time,
so one value could hold a team server for seconds or more). Upgrade team servers. Text from the catalog now loses every
invisible character except the few that flags, emoji and Japanese names need. A key pasted in the wrong place of
`LB_CONFIG` is no longer quoted in the error, log redaction covers master keys and more header forms, and each resource
read or completion in a batch counts against the rate limit. `list_synonyms` with `term` no longer fails on an empty term,
and storefront links work for IPv6 hosts.
