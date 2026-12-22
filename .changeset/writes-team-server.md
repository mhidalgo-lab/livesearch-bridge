---
'livesearch-bridge': minor
---

Opt-in writes on the team server and the Worker (ADR-0021): an owner allows writes per scope, names the `writes` group in
a grant and sets the workspace's write policy. A person approves each change on its page in the panel
(`/admin/changes/{id}`) with a recent sign-in, or a second person where the policy asks for one. An owner can let the MCP
client's prompt count too, which makes an access token equal write access. `LB_WRITES_PER_HOUR` (default 30) limits
writes for the whole deployment. The database gets migration 10.
