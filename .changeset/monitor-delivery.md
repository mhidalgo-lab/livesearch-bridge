---
'livesearch-bridge': minor
---

Search quality monitors:

- A webhook notification that cannot be delivered is tried again for a day, also after a restart. It was dropped after
  three attempts. A receiver may get one twice, with the same `LB-Webhook-Id`.
- A monitor that stops checking (runs that fail in a row, or a pause) is reported, and again when it is back: a new webhook
  type `monitor.health` and a new field `health`. `list_monitors` and the admin API show `missedRuns`.
- The database moves to schema version 14. Back it up first: an older version does not open it afterwards.
