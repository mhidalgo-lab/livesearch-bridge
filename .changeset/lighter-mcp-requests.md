---
"livesearch-bridge": patch
---

The team server (`serve`) does less work for each MCP request: a request that only calls tools now registers just the
tools it calls, and prompt arguments are built with completion only for a `completion/complete` request. Answers are
unchanged (an ungranted tool is still refused exactly like an unknown one, and `initialize` and `prompts/list` look the
same); CPU per request drops by roughly a tenth to a fifth.
