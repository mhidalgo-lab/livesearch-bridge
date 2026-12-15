# Running the team server on Cloudflare Workers

The same server as `serve` (ADR-0015) runs as a Cloudflare Worker with a D1 database (ADR-0016). This page covers
creating the Worker, creating its first owner and moving a database from `serve` to it. P4-10 extends it into the
full deploy guide (plans, limits, custom domains, operations); numbers on limits are in
[ADR-0016](../adr/0016-worker-host.md).

You need a Cloudflare account, Node 24 or newer, and a clone of this repository (`pnpm install`).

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
   database id and plan. The file is gitignored, so no account id is ever committed. `pnpm --filter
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
`--for-import` with `--bootstrap-secret-file <file>` (see below), `--dry-run`. Without `--owner-name` it asks on a terminal.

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

Rotating it later works as on `serve` (new key first, old key after it; the Worker re-seals on its schedule, P4-07).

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

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mhidalgo-lab/livesearch-bridge/tree/main/apps/worker)

The button copies the repository to your GitHub account and builds the `apps/worker` subdirectory on Cloudflare. What
it does and does not do:

- It provisions the D1 database itself (the committed `wrangler.jsonc` names the binding `DB` without an id for this
  reason) and asks for the two secrets named in `.dev.vars.example` and `package.json`: `LB_MASTER_KEY`
  (`openssl rand -base64 32`; keep a copy) and `LB_BOOTSTRAP_SECRET` (at least 32 random characters).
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
- It does not apply the plan preset: the Worker defaults to `LB_PLAN=free`. Change the variable in the dashboard for a
  paid plan.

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
- It writes audit rows `database.import` and one `credential.create` per credential (ids, never keys).
- A bundle may hold at most 900 writes' worth of rows (about 300 users, 300 credentials, 300 scopes, 100 workspaces,
  600 grants and 600 tokens, all together under that sum): D1's Free plan allows 1 000 statements an invocation. A larger
  database is refused with a message; trim old tokens and users first.
- The body limit of the server is 1 MiB; a bundle at that size is refused before opening.

### The bundle

A JSON file with the fields `format` (`livesearch-bridge-transfer`), `version` (`1`), `alg` (`AES-256-GCM`), `nonce` and
`ciphertext` (base64url). The ciphertext is the data as JSON sealed under a random 32-byte transfer key generated for
this export, with associated data `livesearch-bridge-transfer:v1` (so neither the format nor its version can be
changed without the bundle failing to open). The credentials are inside, in plain text, and nowhere else. Details:
[cryptography inventory](../security/cryptography.md) (C12), [threat model](../THREAT_MODEL.md) (T33).

## Round trip, tested

`apps/worker/test/migration.e2e.test.ts` runs the whole path with the real commands: a SQLite database made by
`admin init`, `admin export` to files, `admin import --url` against the built Worker bundle in Miniflare (workerd, D1),
then checks that the old admin and mcp tokens work on the Worker, that the credential opens under the Worker's key (the
upstream sees the original storefront key) and that a second import is refused.
