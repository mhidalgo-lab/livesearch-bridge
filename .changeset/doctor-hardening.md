---
'livesearch-bridge': patch
---

`doctor` reads client files with comments, trailing commas or a byte order mark (VS Code, Windows editors), says
when an unreadable file may hide an entry, finds Claude Code project entries keyed with forward slashes or a
resolved path, marks `${VAR}` references, skips anything that is not a regular file, and never echoes control
characters from a client file.
