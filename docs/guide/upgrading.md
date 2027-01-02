# Upgrading

How to move to a newer version, and what to look at for each one. What may change between versions is in the
[versioning policy](versioning.md); every change is in the
[changelog](../../apps/cli/CHANGELOG.md).

## How to upgrade

| You run | Do this |
|---|---|
| **stdio with `npx`** | Change the entry: `npm install -g livesearch-bridge`, then use `livesearch-bridge` as the command, without `npx` ([why](clients.md#on-your-machine)) |
| **stdio, installed** | `npm install -g livesearch-bridge@X.Y.Z`, then restart the client |
| **Claude Code plugin** | Update it with `/plugin`, then restart. `livesearch-bridge doctor` compares its version with the package |
| **`serve`** or **Docker** | Back up the database, stop the old process, start the new version: [self-hosting, upgrades](self-hosting.md#upgrades) |
| **Cloudflare Worker** | Check out the tag `vX.Y.Z`, run `pnpm install`, then the setup script again: [running it again](cloudflare.md#running-it-again) |

Then:

1. Run `livesearch-bridge doctor` (stdio) or `livesearch-bridge doctor --remote <workspace URL>` (a team server). For
   stdio, a `Deprecated:` line names a setting to replace, and the release that removes it.
2. Reconnect your MCP clients, so they read the new tool list.

**Databases** migrate by themselves on the first start, from any version since 0.3.0, also when you skip versions.
There is no way back: an older version refuses a newer database, so your backup is the rollback.

## Notes by version

Only what can need your attention. Versions that are not listed have none.

### To 0.11.0

- **An RSA admin key of fewer than 2048 bits is refused.** stdio does not start with one, and on a team server admin
  tools fail. Create a new Services Connector key pair.
- **Monitor webhooks have a new type, `monitor.health`**, and a new field, `health`. A receiver that reads
  `monitor.transitions` only should ignore other types. A notification can now arrive twice or late: see
  [monitors](monitors.md#webhook).
- **`check_search_queries` can answer `unknown`** for a query, next to `pass` and `fail`.
- The database migrates to schema version 14.

### To 0.10.0

- **Storefront path patterns with an encoded dot segment (`%2e`) stop the start.** Write the path without dot segments.

### To 0.9.0

- **A malformed setting stops the start even when a credential is missing.** Before, the setup mode hid it.
- **Without credentials, stdio lists every tool** your settings select, and each call answers `LB_CONFIG_MISSING`. Before,
  only `whoami` was listed.
- **Worker:** the configuration has a second cron trigger, every 5 minutes, for
  [search quality monitors](monitors.md). On the Free plan one HTTP request may make 28 upstream requests (30 before).
- **Signatures:** the Docker image and the release files are signed by `mhidalgo-lab/bridge-release`. If you verify them,
  use the new commands in the [Docker guide](docker.md#verify-before-you-run).
- The database migrates to schema version 13.

### To 0.8.0

- **Only owners manage people who hold the `admin` or `writes` group.** When a grant first gives a person one of them,
  their sessions, connected apps, linked sign-ins, and tokens issued by others (or before 0.8.0) end.
- **Check older tokens.** Tokens of people who already hold `admin` keep working, whoever issued them. If an administrator
  who is not an owner may have issued one, revoke it.
- Unlinking a sign-in ends the sessions it opened.
- [Writes](writes.md) are new and off. The database migrates to schema version 10.

### To 0.7.0

- **A grant without groups means every group except `admin`.** To give a person the [admin tools](admin-tools.md), an owner
  names `admin` in the grant.
- Administrators get 403 when they change a grant that has the `admin` group, or the scopes of a workspace that has it.
- `diagnose_product_visibility` and `diagnose_facet` declare a higher cost (10 and 8 requests). A lower
  `LB_CALL_BUDGET` hides them; `whoami` lists what is hidden.
- The database migrates to schema version 9.

### To 0.6.0

- OAuth is new and off unless `LB_OAUTH=on`. On a Worker it needs the bindings `RATE_LIMIT_OAUTH` and
  `RATE_LIMIT_OAUTH_REGISTER` of `wrangler.jsonc` ([OAuth guide](oauth.md)).
- The database migrates to schema version 8.

### To 0.5.0

- Sign-in and the panel are new and off until you set `LB_PUBLIC_URL` and a provider.
- Per-tool usage rows are removed after `LB_AUDIT_RETENTION_DAYS`, like the audit log.
- The database migrates to schema version 7.

### To 0.2.0

- **An unset or empty `LB_API_KEY` or `LB_ENVIRONMENT_ID` starts the setup mode** instead of a server whose calls fail
  with HTTP 403.
- With `LB_CONFIG`, the settings for the single environment scope (`LB_CUSTOMER_GROUP_NAMES`, `LB_STOREFRONT_*`,
  `LB_OPTIMIZER_*`) are refused instead of ignored: move them into the file.
- An API key must be 8 to 512 visible ASCII characters.
- The declared costs of `search_products`, `get_facets`, `compare_search_scopes` and `diagnose_product_visibility` rise by
  one request.
