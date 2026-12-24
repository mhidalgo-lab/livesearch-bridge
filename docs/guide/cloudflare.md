# Running the team server on Cloudflare Workers

The same server as `serve` (ADR-0015) runs as a Cloudflare Worker with a D1 database (ADR-0016): the same admin API,
workspaces, grants, device tokens, audit log and MCP endpoint, with no machine of your own to run. This guide covers
choosing a plan, deploying, what it costs, a custom domain, keeping it running (keys, scheduled jobs), moving a `serve`
database to it, troubleshooting and removing it. The reasoning and the measurements behind the numbers are in
[ADR-0016](../adr/0016-worker-host.md).

You need a Cloudflare account, Node 24 or newer, and a clone of this repository (`pnpm install`).

Contents: [plans and limits](#plans-and-limits), [costs](#costs), [set up with the script](#set-up-with-the-script),
[the button](#deploy-to-cloudflare-button), [custom domain](#custom-domain), [scheduled jobs](#scheduled-jobs),
[key rotation](#key-rotation), [moving from `serve`](#moving-a-serve-database-to-a-worker),
[troubleshooting](#troubleshooting), [teardown](#teardown).

## Plans and limits

`LB_PLAN` is `free` (the default) or `paid`. It sets ceilings that keep one request inside what the platform allows an
invocation; a setting above its ceiling fails the boot, naming the setting.

| | `free` | `paid` |
|---|---|---|
| Upstream requests per HTTP request (shared by all calls of a JSON-RPC batch) | 28 | 900 |
| Call budget ceiling (`LB_CALL_BUDGET`) | 8 | 100 |
| Concurrency per credential | 4 | 6 |
| Upstream timeout | 15 s | 20 s |
| Response cache | 16 MiB | 32 MiB |
| Platform: CPU per invocation | 10 ms | 30 s by default |
| Platform: D1 queries per invocation (a batch counts as one; read 2026-12-24) | 1 000 | 10 000 by default |
| Platform: external subrequests per invocation | 50 | 10 000 |
| Platform: cron triggers per account | 5 | 1 000 |

The ceiling of 28 upstream requests on Free is below the platform's 50 because the same invocation also makes D1
queries. Cloudflare raised D1's own limit from 50 to 1 000 queries on Free, but its limits page also counts requests to D1
among the 50 subrequests of an invocation, so the preset still keeps the total within 50: a request that authenticates (2 queries), resolves access (1), may read the
day's usage for `whoami` (1), writes one audit batch per call (at most 10 calls), reads monitors for some of them and takes the daily
quota once per upstream attempt is at most 50. A test keeps this arithmetic true. When a batch runs out of budget the
remaining calls fail with `LB_BUDGET_EXHAUSTED` and a hint to send them in another request. A tool whose cost is above
the effective call budget is not offered, and `whoami` lists it by name.

**CPU is the limit to watch on Free.** On the platform an authenticated MCP request costs about 7 to 9 ms of CPU at the
median and a boot (the first request of an isolate) 30 to 120 ms, against Free's 10 ms. The platform tolerates an isolate
that occasionally runs over; one that does so consistently is stopped (error 1102). Nothing failed in testing, but there is
no headroom. **Use `paid` for a team**: Free suits trying the server out and a few users (the measurements are in the ADR).
So that Free stays inside what it can do, its call budget ceiling is 8, which **hides two tools there**:
`check_search_queries` (cost 20) and `diagnose_product_visibility` (cost 10). `whoami` names them ("Not offered because one
call may spend at most 8 upstream requests"), and they appear with `LB_PLAN=paid`. The other composites
(`scan_listing_quality`, `diagnose_facet`, `compare_search_scopes`) stay.

Rate limits: the default limiter is the Rate Limiting binding. Its counts are per Cloudflare location and eventually
consistent, so the limits (120 calls a minute per token, 240 per user, 600 per credential, 20 failed sign-ins a minute per
address) are approximate across the world. The numbers live in `wrangler.jsonc`, not in `LB_RATE_LIMIT_PER_MINUTE`. The
opt-in `LB_RATE_LIMITER=durable-object` is exact and shared, adds about 150 ms to each request from a client far from the
object, and uses Durable Object quota (see costs). Switch with a deploy that sets the variable:

```sh
npx wrangler deploy --config apps/worker/wrangler.local.jsonc --keep-vars --var LB_RATE_LIMITER:durable-object
```

(or set the variable in the dashboard; `pnpm cf:setup` keeps it afterwards). Use `--var LB_RATE_LIMITER:binding` to go
back.

## Costs

| | Free | Paid (Workers Standard) |
|---|---|---|
| Worker requests | 100 000 a day | 10 million a month included, then per million |
| CPU time | 10 ms per request, no charge | 30 million CPU ms a month included, then per million |
| D1 rows written | 100 000 a day | 50 million a month included, then per million |
| D1 rows read | 5 million a day | 25 billion a month included, then per million |
| D1 storage | 5 GB in all | 5 GB included, then per GB-month |
| Durable Object requests (only with `durable-object`) | 100 000 a day | 1 million a month included, then per million |
| Durable Object rows written | 100 000 a day | as per the Durable Objects price list |

Amounts change: read the Workers, D1 and Durable Objects pricing pages before committing. What drives the cost of this
server:

- **D1 rows written are the first limit on Free.** Each tool call writes an audit row, a usage counter and the token's
  last-used time. About 25 000 calls a day reaches Free's 100 000 rows written, and a purged audit row is a row written
  too. When the quota is out D1 writes fail and so do requests until the day rolls over (UTC).
- **Audit growth.** 90 days of 30 000 calls a day is a few GB at most. Lowering `LB_AUDIT_RETENTION_DAYS` is the lever
  for storage, and has no effect on the daily writes.
- **Durable Object limiter.** One Durable Object request per limit check (several per tool call that makes upstream
  requests), and one row written per bucket of an allowed check: about 50 000 checks a day is Free's ceiling. On Free
  prefer the default binding.
- **The binding limiter, the cron trigger and the bootstrap** have no separate charge listed.
- Upstream Live Search requests are made from the Worker with your storefront key and do not cost Cloudflare anything
  beyond the request.

Latency is mostly D1: an authenticated request makes about three D1 round trips, and D1 lives in one location. Create the
database near your users if it matters (`wrangler d1 create --location`, before running `cf:setup`, with the same name).

## Set up with the script

```sh
npx wrangler login                 # or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID
pnpm cf:setup --owner-name "Ada" --owner-email ada@example.com --save-master-key ./master.key
```

`pnpm cf:setup --dry-run` first checks the login, looks for the database and the Worker and prints what it would do,
without changing anything.

What it does, in order:

1. Checks that wrangler is logged in (and asks you to name the account if your login has several: `--account-id`).
2. Finds the D1 database by name (`--database-name`, default the Worker name) or creates it.
3. Writes `apps/worker/wrangler.local.jsonc`, generated from the committed `wrangler.jsonc` with your Worker name,
   database id, plan and rate-limit namespace ids. The file is gitignored, so no account id is ever committed. `pnpm --filter
   @livesearch-bridge/worker run deploy:worker` deploys with it (do not use `pnpm ... deploy`: that is pnpm's own
   command, not the package script). `pnpm build` and `pnpm test` keep using `wrangler.jsonc`.
4. Generates a master key (32 random bytes) **only if the Worker has none**. A Worker counts as new only when wrangler
   answers with the exact "no such Worker" error (code 10007) **and** a second, independent check agrees; any other
   answer stops the run before anything changes, because a wrong guess would replace the master key.
5. Generates `LB_BOOTSTRAP_SECRET` and deploys the Worker with both secrets in the same version. On an existing
   Worker it deploys with `--keep-vars`, so variables you set in the dashboard survive, and without `--plan` the
   current plan is left alone. The workers.dev URL is taken from wrangler's output only if it belongs to this Worker's
   name; otherwise pass `--url`.
6. Calls `POST /admin/v1/bootstrap`, which creates the owner, a workspace and two device tokens.
7. Prints the tokens **once** (or writes them to `--tokens-file`, and prints them too if that write fails) right after the
   owner exists, before anything else can go wrong, and shows how to connect an agent (the snippet reads the token from
   an environment variable, so it stays out of your shell history).
8. Deletes `LB_BOOTSTRAP_SECRET`, which publishes a new version without it: the bootstrap endpoint is then gone, not
   only refused. This also happens when the bootstrap fails (429, a 5xx, a refused secret, a timeout); the message
   then says to retry with `pnpm cf:setup --bootstrap`.

The paths of `--save-master-key`, `--tokens-file` and `--bootstrap-secret-file` are checked **before** anything is
deployed: they must not exist and their folder must. If a bootstrap attempt gets no clear answer (network error,
timeout, an unreadable reply) and a later attempt gets `409`, the earlier one may have created the owner and lost its
tokens; the script says so. If you have no admin token then, none can be recovered: use another `--worker-name` and
`--database-name`, or delete the D1 database in the dashboard, and run again.

Flags: `--worker-name`, `--database-name`, `--plan free|paid`, `--owner-name`, `--owner-email`, `--workspace`,
`--url` (a custom domain), `--account-id`, `--save-master-key <file>`, `--show-master-key`, `--tokens-file <file>`,
`--for-import` with `--bootstrap-secret-file <file>` (see below), `--no-cron`, `--ratelimit-namespace-base <n>`, `--dry-run`.
Without `--owner-name` it asks on a terminal. Run `pnpm build` first only if you also use the CLI from this clone.

The Rate Limiting namespace ids are shared by every Worker of an account that uses the same number, so the generated
file gives each Worker six ids derived from its name (stable on every run). Pass `--ratelimit-namespace-base <n>` to
pick them yourself. `--no-cron` leaves out the hourly trigger when the account has none left.

### The master key

`LB_MASTER_KEY` seals every storefront key stored in the database. Cloudflare cannot show a secret again, and **losing
the key means losing the stored storefront keys** (users, workspaces and grants stay usable; the keys have to be
entered again). So decide about a copy while the script generates it:

- `--save-master-key <file>` writes it to a new file, mode 0600 (never overwrites; on Windows there is no such mode and
  only the permissions of the folder protect it). Move it into a password manager
  and delete the file.
- `--show-master-key` prints it once on stderr.
- With neither, the script asks on a terminal and otherwise keeps no copy and says so. The script never prints the key
  unasked and never stores it anywhere on its own.

Rotating it later is described under [key rotation](#key-rotation).

### Sign-in and the panel

`cf:setup` also prints a **setup code** after the owner is created (one use, 30 minutes). To let people sign in, set the
variables `LB_PUBLIC_URL` (your custom domain, `https:`) and the provider's id, and the secrets
(`npx wrangler secret put LB_GITHUB_CLIENT_SECRET --name <worker>`, likewise `LB_GOOGLE_CLIENT_SECRET` and
`LB_OIDC_CLIENT_SECRET`), then open `<LB_PUBLIC_URL>/auth/setup` and use the code
([details](identity-providers.md)).
Redeploy with `--keep-vars` (the script does when the Worker exists) so these variables stay. A code that expired:
`livesearch-bridge admin setup-code --server <url>` with an admin token in `LB_ADMIN_TOKEN`. With Cloudflare Access in
front, use `LB_CF_ACCESS_TEAM` and `LB_CF_ACCESS_AUD` instead of a client secret.

OAuth for MCP clients (claude.ai, the mobile apps) is the variable `LB_OAUTH=on` plus, optionally,
`LB_OAUTH_CLIENT_METADATA_HOSTS`; the Worker limits the anonymous OAuth endpoints with the `RATE_LIMIT_OAUTH` and
`RATE_LIMIT_OAUTH_REGISTER` bindings. See [OAuth](oauth.md), including what to exclude from a Cloudflare Access
application.

### Running it again

`pnpm cf:setup` is safe to repeat, and is also the way to deploy an update. It reads the state from Cloudflare:

- an existing database is reused;
- an existing master key is **never replaced**;
- a Worker without a bootstrap secret is taken to be initialised: no bootstrap, no new secret, just a deploy;
- a bootstrap secret left over from an interrupted run (or from `--for-import`) is replaced by a new one, and a `409`
  from the Worker (an owner already exists) skips the bootstrap and still removes the secret. In that case the script
  does not ask for an owner name or email (use `--owner-name` and `--owner-email` if no owner exists yet);
- the plan and dashboard variables of an existing Worker are kept; `--plan` changes the plan.

If the script cannot tell whether the Worker exists (for instance a network error while listing its secrets), it stops
before changing anything. `--bootstrap` forces a bootstrap attempt when nothing is left to say that one is needed.
Tokens are shown only when the owner is created; `--tokens-file <file>` also writes them to a new 0600 file.

It runs the wrangler installed in this repository with Node itself, without a shell, so the same command works on
Windows, macOS and Linux. Secrets reach wrangler in a temporary 0600 file that is deleted afterwards (also on Ctrl-C and SIGTERM), never as an
argument, and are removed from any wrangler output before it is shown. Wrangler can read secrets from stdin only for a
Worker that already exists, so the first deploy needs the file. On Windows the file has no mode 0600: only the ACL of
your temporary folder protects it, and the script warns.

## Deploy to Cloudflare button

[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/mhidalgo-lab/livesearch-bridge/tree/main/apps/worker)

The button copies the repository to your GitHub account and builds the `apps/worker` subdirectory on Cloudflare. What
it does and does not do:

- It provisions the D1 database itself (the committed `wrangler.jsonc` names the binding `DB` without an id for this
  reason) and asks for the two secrets named in `.dev.vars.example` and `package.json`: `LB_MASTER_KEY`
  (`openssl rand -base64 32`; keep a copy) and `LB_BOOTSTRAP_SECRET` (at least 43 characters: `openssl rand -base64url 32`).
- It **does not create the first owner.** Until you do, the Worker has no users. Do it right after the deploy, with the
  bootstrap secret you entered, from a file (never on a command line that others can read):

  ```sh
  curl -sS https://<your-worker>.workers.dev/admin/v1/bootstrap \
    -H "LB-Bootstrap-Secret: $(cat bootstrap.secret)" -H 'content-type: application/json' \
    -d '{"owner":{"name":"Ada","email":"ada@example.com"}}'
  ```

  The answer holds the admin and the mcp token once. Then delete the secret in the dashboard (or `npx wrangler secret
  delete LB_BOOTSTRAP_SECRET --name <worker>`), which closes the endpoint. Between the deploy and that step anyone who
  knows the secret could become the owner: do both at once.
- `wrangler.jsonc` aliases the workspace packages to their **source**, so the Worker needs no prebuilt `dist` of any
  package: the default build and deploy commands of the button are enough. (This path has not been exercised end to
  end yet; the script above is the tested way.)
- Its rate-limit namespace ids are the placeholders of `wrangler.jsonc` (1001 to 1004): change them first if another
  Worker of your account uses them, or the two share counters.
- It does not apply the plan preset: the Worker defaults to `LB_PLAN=free`. Change the variable in the dashboard for a
  paid plan.

## Custom domain

The Worker answers on `https://<worker>.<your-subdomain>.workers.dev`. To use your own name:

1. In the dashboard open the Worker, Settings, Domains and routes, and add a **Custom Domain** (the zone must be on
   Cloudflare; the certificate is issued for you). A route (`wrangler.jsonc` `routes`) works too, but then Cloudflare
   delivers requests for the route's hosts only.
2. Set the variable `LB_ALLOWED_HOSTS` to the host (`livesearch.example.com`; a comma-separated list) in the dashboard,
   Variables. `pnpm cf:setup` deploys with `--keep-vars`, so it stays. With it set, a request for any other host,
   including the `workers.dev` name, is refused. Without it every host Cloudflare routes to the Worker is accepted, which
   is safe on Workers (Cloudflare delivers only the names bound to the Worker, so DNS rebinding does not apply) but leaves
   `workers.dev` open.
3. Turn off the `workers.dev` route (Settings, Domains and routes) if you want it closed at the edge too.
4. Run `pnpm cf:setup --url https://livesearch.example.com` once if you need the script's printed connect snippet to show
   the custom name; the flag changes only what it prints.
5. Browser-based clients also need `LB_ALLOWED_ORIGINS` (none by default).

Put a WAF or rate rule in front of the admin and MCP paths if the address is public: failed sign-ins are throttled per
address, but a flood of unknown tokens still costs a D1 query each (threat model T35). The custom-domain steps were not
run end to end on the staging account (it had no zone), so they follow the platform's documented behaviour.

## Scheduled jobs

The Worker has two cron triggers, set in `apps/worker/wrangler.jsonc` (Workers Free allows 5 per account across all your
Workers): `*/5 * * * *` runs the due [search quality monitors](monitors.md), 1 per run on Free and 10 on Paid, and
`0 * * * *` (every hour, UTC) runs the maintenance jobs below. On an account without two triggers left, deploy with
`pnpm cf:setup --no-cron`: the Worker then has no jobs, monitors never run, the audit log is never purged and keys are not
re-sealed by the platform.

A monitor run shares the request limits of a call. On Free one tick has 10 ms of CPU time, which one small monitor fits
poorly at worst; if ticks are cut off, the run's lease ends after 10 minutes and the next slot is tried.

Each hourly run does two things, in this order.

**Audit purge.** Deletes audit rows older than `LB_AUDIT_RETENTION_DAYS` (default 90, at most 3650). A run deletes batches of
1 000 until none are left, or until it has spent 16 batches (16 000 rows) or 20 seconds; then it reports `partial` with
`more=possible`, and the next runs clear the rest (up to 384 000 rows a day, more than a busy token writes). The same
run also deletes the daily and per-tool usage counters older than the retention, and the sign-in state that can no longer
be used: sessions that ended or expired more than a day ago, login transactions that expired, and setup codes that were
used or expired more than a day ago (a bounded batch of deletes, three D1 queries). Monitor runs older than the retention
go too, up to 1 000 per run.

**Master-key re-seal.** While any stored credential is sealed under a key other than the first one in `LB_MASTER_KEY`,
each run re-seals up to 100 of them under the first key. This is what `livesearch-bridge rotate-keys` does locally, in
slices (see [key rotation](#key-rotation)).

Every job that did something, or failed, writes one audit row with action `admin`, no user, and the name
`job.audit-purge` or `job.rotate-keys`:

| `outcome` | Meaning |
|---|---|
| `ok` | Did its work. `target` holds counts, for example `deleted=500 retentionDays=90` or `resealed=100 conflicts=0 failed=0 remaining=150`. |
| `partial` | The purge stopped at its per-run budget with rows left (`more=possible`), or some records could not be opened (`failed`) or changed while the job ran (`conflicts`). Conflicts clear on the next run; `failed` does not, and repeats every run until you fix the record or delete the credential. |
| `error` | The job could not run. `target` is `failed=boot` when the Worker could not boot (the log line `boot failed` says why), otherwise `failed=` and the error class. |

A run with nothing to do writes nothing. Read the rows with `GET /admin/v1/audit?action=admin` (admin token) or the
`scheduled job` lines of the Worker's logs (`npx wrangler tail <worker>`).

On staging the trigger fired by itself at the top of the hour and booted the app (about 29 ms of CPU). To try a run
locally: `wrangler dev --test-scheduled`, then `curl "http://localhost:8787/__scheduled?cron=0+*+*+*+*"`.

## Key rotation

The master key (`LB_MASTER_KEY`) seals every stored storefront key. To replace it:

1. Put the new key first and keep the old one after it. `cf:setup` never replaces an existing key, so set the secret
   yourself, with the value on stdin so it stays out of your history:
   `printf '%s,%s' "$NEW" "$OLD" | npx wrangler secret put LB_MASTER_KEY --name <worker>` (the new key is
   `openssl rand -base64 32`; keep a copy).
2. Wait for the old versions to drain (an isolate of the old version still seals new credentials under the old key) and
   for the hourly job to re-seal: do not remove the old key until the audit log shows a `job.rotate-keys` row with
   `remaining=0` (100 credentials per run: with 250 credentials about three hours).
3. Remove the old key: `printf '%s' "$NEW" | npx wrangler secret put LB_MASTER_KEY --name <worker>`.

Removing it earlier makes the boot refuse to serve, because a stored secret names a key no configured key has (`/readyz`
reports `keys`). Device tokens are not sealed with it: replace those with the admin commands, as on `serve`.
If the master key is lost the stored storefront keys cannot be opened and must be entered again; users, workspaces and
grants survive.

## Moving a `serve` database to a Worker

Move the users, credentials, scopes, workspaces, grants and device tokens without typing a storefront key again, and
without a plain-text key leaving your control. Old device tokens keep working. The audit log is not moved (the
Worker's starts on the day of the move), and neither are revoked or expired tokens.

You need the master key of the old server (to open the credentials) and an **empty** Worker: deployed, with
`LB_BOOTSTRAP_SECRET` set and no owner yet. `cf:setup --for-import` deploys exactly that and stops, instead of creating
an owner:

```sh
# 1. On any machine with this repository: an empty Worker, and the bootstrap secret in a new 0600 file.
pnpm cf:setup --for-import --bootstrap-secret-file bootstrap.secret --save-master-key ./master.key

# 2. On the machine that runs serve (stop serve first, see below): an encrypted bundle and, in a separate file, its key (both mode 0600).
export LB_DB_PATH=/data/livesearch-bridge.db
export LB_MASTER_KEY_FILE=/run/secrets/lb-master-key
livesearch-bridge admin export --out bundle.json --key-file transfer.key

# 3. Import into the Worker. The bootstrap secret comes from a file, LB_BOOTSTRAP_SECRET or a hidden prompt, never
#    from an argument value. The transfer key comes from its file or a hidden prompt.
livesearch-bridge admin import --url https://<your-worker>.workers.dev \
  --bundle bundle.json --key-file transfer.key --bootstrap-secret-file bootstrap.secret

# 4. Close the bootstrap door and update: the run finds the owner (409), skips the bootstrap and deletes the secret.
#    It does not ask for an owner name or email, and keeps the plan and variables of the Worker.
pnpm cf:setup
```

Then delete `bundle.json`, `transfer.key` and `bootstrap.secret`, and point your clients at the Worker. Device tokens
are unchanged. The credentials show status `unknown` until the Worker checks them:
`LB_ADMIN_TOKEN=<admin token> livesearch-bridge admin --server https://<worker> credentials test <name>`.

The bundle also carries each person's sign-in identity (which provider account is bound to which user), so people sign in
on the Worker as before; sessions, logins in flight and setup codes are not moved. A bundle from an earlier version has no
identities: use a setup code to bind them again.

**Export with `serve` stopped.** The export reads the tables one after another, not in one snapshot, so writes during
it can make the bundle mix two states. Stop `serve` (or freeze writes), export, then import. Tokens you revoke on the
old server **after** the export come back as live on the Worker: revoke them again there. `import` prints how many
device tokens it carried over.

Without `--key-file`, `export` prints the transfer key once on stderr (never stdout). Keep it apart from the bundle:
whoever has both can read every storefront key in it. The Worker keeps the endpoint open until step 4 (it answers
`409` after the import, but the secret is still set), so do not leave it there.

If you deployed with the button instead, the Worker is already empty with a bootstrap secret you chose: skip step 1.

`admin import --local --bundle ... --key-file ...` writes the same bundle into an **empty local database** (for
example a new `serve` host with a different master key); it is the same code the Worker runs.

### What the import does and refuses

- It works only while the database has no users (`409` otherwise) and needs the bootstrap secret like any bootstrap.
- It validates the whole bundle before writing anything: shapes, sizes, unique names and ids, that every reference
  points at something in the bundle, and that there is at least one enabled owner. The error names the field, never
  the value.
- It re-seals each credential under the Worker's **first** master key, with associated data bound to the record id,
  and then writes everything in one batch (one transaction): all or nothing.
- It writes audit rows `database.import` and one `credential.create` per credential (`admin-credential.create` for an
  admin key pair, ADR-0020; ids, never keys). The Worker keeps imported admin keys and signed tokens in memory per
  isolate, like its other caches.
- A bundle may hold at most 900 writes' worth of rows (about 300 users, 300 credentials, 300 scopes, 100 workspaces,
  600 grants and 600 tokens, all together under that sum): D1's Free plan allows 1 000 statements an invocation. A larger
  database is refused with a message; trim old tokens and users first.
- The body limit of the server is 1 MiB; a bundle at that size is refused before opening.

To move only some scopes into a Worker that is already in use, or out of one, use
[`admin scopes export` and `import`](admin.md#moving-scopes-yaml-serve-and-a-worker) instead.

### The bundle

A JSON file with the fields `format` (`livesearch-bridge-transfer`), `version` (`1`), `alg` (`AES-256-GCM`), `nonce` and
`ciphertext` (base64url). The ciphertext is the data as JSON sealed under a random 32-byte transfer key generated for
this export, with associated data `livesearch-bridge-transfer:v1` (so neither the format nor its version can be
changed without the bundle failing to open). The credentials are inside, in plain text, and nowhere else. Details:
[cryptography inventory](../security/cryptography.md) (C12), [threat model](../THREAT_MODEL.md) (T33).

### Round trip, tested

`apps/worker/test/migration.e2e.test.ts` runs the whole path with the real commands: a SQLite database made by
`admin init`, `admin export` to files, `admin import --url` against the built Worker bundle in Miniflare (workerd, D1),
then checks that the old admin and mcp tokens work on the Worker, that the credential opens under the Worker's key (the
upstream sees the original storefront key) and that a second import is refused.

On staging the same path was run on the platform: a Worker deployed with `--for-import`, a bundle exported from a local
database and imported with `admin import --url`, the old tokens working afterwards, the credential opened under the
Worker's key, and the endpoint closed by the next `cf:setup` run (ADR-0016, "Staging results").

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| `cf:setup`: "Could not read the Worker's secrets, so nothing was changed" | wrangler failed for a reason other than a missing Worker (network, login, a wrangler version whose message is not recognised) | Read the lines below it; run `npx wrangler whoami`; the script stops on purpose rather than guess and replace a master key |
| `cf:setup`: "no cron trigger left" | The account has used its cron triggers (Free: 5). The code was uploaded, the hourly jobs were not scheduled | Delete a cron trigger of another Worker, upgrade, or run again with `--no-cron` |
| Another Worker's rate limits seem to affect this one | Two Workers use the same Rate Limiting namespace id | `cf:setup` derives ids from the Worker name; set `--ratelimit-namespace-base` if two names collide or you deploy with plain `wrangler deploy` (the committed file's ids are placeholders) |
| `503 unavailable` with `Retry-After` | The boot failed (a missing secret or binding, a bad variable, a key the ring lacks, D1 down) and is retried after a backoff | `npx wrangler tail <worker>` and read `boot failed`; fix and deploy; `/readyz` reports which check fails |
| Error 1102 or "exceeded CPU" (Free) | The request used more than 10 ms of CPU, repeatedly | Move to the Paid plan and set `LB_PLAN=paid`; on Free, lower `LB_CALL_BUDGET` so more of the costly tools are hidden |
| `LB_BUDGET_EXHAUSTED` | The batch used up its upstream requests for one HTTP request | Send the remaining calls in another request |
| `check_search_queries` or `diagnose_product_visibility` is missing | On Free the call budget ceiling is 8 and these cost 20 and 9; any tool above the effective call budget is hidden | `whoami` names them under `hiddenByBudget`; use `LB_PLAN=paid` to get them |
| `429` with `Retry-After: 60` | A rate limit, or 20 failed sign-ins from one address in a minute | Wait; the binding's counts are per location and approximate |
| Writes fail all at once, late in the day (Free) | D1's 100 000 rows written a day are used up | Lower the call rate, or go Paid; check usage in the dashboard (D1, Metrics) |
| `POST /admin/v1/bootstrap` answers `409` or `401` | The owner exists (`409`) or the endpoint is gone (`401`). Right after `cf:setup` an old isolate can answer `409` for a few seconds | Nothing to do; the endpoint exists only while `LB_BOOTSTRAP_SECRET` is set |
| `/readyz` reports `keys` | A stored secret names a master key that is not configured | Put the missing key back (see key rotation) |
| A scope check says "Check LB_ENVIRONMENT" | The hint is the `serve` and stdio wording; on a Worker there is no such variable | The environment is part of the scope (`admin scopes update --environment ...`) |
| Upstream answers 403 | The storefront key is wrong or belongs to the other environment | `admin credentials test <name>`; set the key again with `credentials set-key` |

Logs: `npx wrangler tail <worker> --format json` (each invocation has `cpuTime`, in whole milliseconds, and the structured
log lines). Observability is on in `wrangler.jsonc`; the dashboard shows CPU quantiles per Worker.

## Teardown

This deletes the server's users, grants, stored keys and audit log. Export first if you may want them (`npx wrangler d1
export <database> --remote --output backup.sql`; the file holds sealed keys, keep it private).

```sh
npx wrangler delete --name <worker> --force      # the Worker, its secrets, cron trigger and Durable Object class
npx wrangler d1 delete <database> -y             # the database; the name is the Worker's unless you chose another
```

Check the dashboard for leftovers (a custom domain you added stays on the zone until you remove it). Then delete
`apps/worker/wrangler.local.jsonc`, which `cf:setup` generated, and revoke any device token a client still holds: they
stop working once the Worker is gone, but the clients' configuration still names it.
