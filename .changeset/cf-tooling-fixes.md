---
'livesearch-bridge': patch
---

`admin export` now checks that the bundle and key file targets are free (and their folder exists) before reading the database, removes the key file if the bundle cannot be written, and says to stop `serve` while exporting and that tokens revoked afterwards come back as live. `admin import` reports how many device tokens were carried over and names `--url` in URL errors. The file-mode messages no longer claim mode 0600 on Windows.
