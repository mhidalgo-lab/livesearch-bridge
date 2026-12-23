# Long calls as MCP tasks

`check_search_queries`, `scan_listing_quality` and `compare_search_scopes` can take a while. A client that declares the
[Tasks extension](https://modelcontextprotocol.io/specification/2026-07-28) (`io.modelcontextprotocol/tasks`) gets a
task id at once, polls `tasks/get` for the progress and the result, and can stop it with `tasks/cancel`. Any other
client gets the result of the call, as always. Nothing to set up: it is on unless `LB_TASKS=off`.

- The result is the one a plain call gives, with the same limits, quota, audit row and telemetry.
- A task and its result can be read for 10 minutes. After that it is deleted: within about 5 minutes on `serve`; on the
  Worker when the next task is made, or by the hourly job.
- Only the token or connected app that started a task can read or cancel it, and only while it still has the tool and
  the scopes. Anybody else is told "Task not found".
- You can have 3 tasks working and 20 kept. Past that, a call answers directly.
- A cancelled task sends no further request to Live Search.
- There are no push notifications; the client polls.

## Where tasks are kept

| | Kept in | Note |
|---|---|---|
| stdio | memory | Gone when the client closes the server. |
| `serve` | the database | Closing the server stops running tasks and records them as failed. A task whose process died is reported as failed after a minute. |
| Cloudflare Worker | D1 | The work continues after the answer for at most 25 seconds; a longer task fails and says so. |

Stored results hold catalog text and are not encrypted; see [data protection](../security/data-protection.md).
