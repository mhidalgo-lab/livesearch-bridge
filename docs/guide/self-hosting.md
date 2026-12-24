# Self-hosting the team server

`livesearch-bridge serve` is one Node process with one SQLite file. This guide takes it from nothing to a service you
can leave running: first start, Docker or systemd, a TLS reverse proxy, backups, key rotation and upgrades. For what
each setting means see [configuration](configuration.md#team-server-livesearch-bridge-serve); for managing users and
workspaces see [admin](admin.md); for the reasoning behind the choices see [ADR-0015](../adr/0015-team-server.md) and
the [security inventories](../security/README.md).

Commands are written as `livesearch-bridge ...` (a global install, `npm install -g livesearch-bridge`). With `npx` write
`npx -y livesearch-bridge ...`; with the container image see [Docker](#docker). Blocks marked `sh ci` below are run by
`pnpm check:self-hosting` in CI against the built CLI, in order, in a scratch directory, so the commands on this page
are the commands that work. `STATE_DIR` is a variable of this guide (where state lives), not a setting of the server.

**What you are running**

- One process per database: rate limits, the response cache and the failed-login throttle live in memory, and SQLite
  allows one writer at a time. For more capacity run a bigger machine, not a second copy on the same file.
- It speaks plain HTTP. Anything other than loopback needs TLS in front ([reverse proxy](#reverse-proxy)).
- Node 24 or newer (it uses the built-in `node:sqlite`), or the container image.
- The stored storefront keys are as safe as the master key and the database file are kept apart. Read
  [data protection](../security/data-protection.md) before deciding where backups go.

## First run

Choose where state lives, make a master key and keep it out of the database directory's backups.

```sh ci
export STATE_DIR="${STATE_DIR:-/var/lib/livesearch-bridge}"
mkdir -p "$STATE_DIR"
umask 077
openssl rand -base64 32 > "$STATE_DIR/master.key"
export LB_MASTER_KEY_FILE="$STATE_DIR/master.key"
export LB_DB_PATH="$STATE_DIR/livesearch-bridge.db"
```

(In production keep `master.key` somewhere else, such as `/etc/livesearch-bridge/`, mode `0400`; the paths here only
keep the example in one place. Use the file form, or a Docker secret, rather than `LB_MASTER_KEY`: an environment
variable shows in `docker inspect` and in the process environment. `serve` warns when the file is readable by group
or other.) Create the first owner, a workspace and two device tokens, printed once: an `admin` token
(`LB_ADMIN_TOKEN` for `admin --server`; never in an agent configuration) and an `mcp` token (for the MCP client):

```sh ci
livesearch-bridge admin init --name "Ada" --email ada@example.com --workspace team
```

Store a storefront key. It is read from stdin (never an argument) and sealed with the master key; without a scope the
key is saved unchecked and is tested the first time a scope uses it:

```sh ci
printf '%s' 'example-storefront-key-0001' | livesearch-bridge admin credentials create --name shop-key --key-stdin
livesearch-bridge admin credentials list
```

Then add the scope, connect them and put the scope in the workspace, as in [admin](admin.md#bootstrap). Start the
server (in production the service manager does this) and check it:

```sh ci
livesearch-bridge serve 2>> "$STATE_DIR/serve.log" &
SERVER_PID=$!
for _ in $(seq 1 100); do
  curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/healthz" > /dev/null 2>&1 && break
  sleep 0.1
done
curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/healthz"; echo
curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/readyz"; echo
```

`/healthz` says the process is up; `/readyz` also checks the database, the schema version and that every stored key
opens with the configured master keys (`503` with `reason` `storage`, `schema` or `keys` otherwise). Clients connect to
`https://livesearch.example.com/mcp/team` with the header `Authorization: Bearer <mcp device token>` (an `admin` token
is refused there, and an `mcp` token is refused by `/admin`). Every request needs a token, also for [pass-through workspaces](configuration.md#pass-through-workspaces).

```sh ci
kill "$SERVER_PID"
wait "$SERVER_PID" || true
```

The server stops on `SIGTERM` or `SIGINT` after finishing the requests in flight (5 seconds at most).

## Docker

The image runs `serve` as uid 65532 on a distroless base with no shell. Everything is configured with `LB_*` variables;
the only writable path is `/data`. A compose file with a read-only root, a volume for the database and the master key
as a secret file:

```yaml
# compose.yaml
services:
  livesearch-bridge:
    image: ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0   # pin by digest after cosign verify
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    pids_limit: 200
    mem_limit: 512m
    ports:
      - "127.0.0.1:8787:8787"          # the reverse proxy is the only client
    environment:
      LB_MASTER_KEY_FILE: /run/secrets/lb_master_key
      LB_SERVE_ALLOWED_HOSTS: livesearch.example.com
      LB_TRUST_PROXY: "true"
    secrets:
      - lb_master_key
    volumes:
      - lb-data:/data

volumes:
  lb-data: {}

secrets:
  lb_master_key:
    file: ./master.key                  # openssl rand -base64 32 > master.key; chown 65532 master.key; chmod 0400
```

- A named volume takes the ownership of `/data` in the image (uid 65532). A bind mount must be `chown 65532:65532`.
- The compose `file:` secret is a bind mount of the file, so its host owner must let uid 65532 read it (`chown 65532`
  and `chmod 0400`, as above). Never put the key in `environment:` of a file you commit.
- The image has a `HEALTHCHECK` (`livesearch-bridge healthcheck`, a request to `/healthz` on the container's own
  port), so `docker compose ps` shows `healthy`.
- Admin commands run in a one-off container on the same volume and secret; the entrypoint is the CLI:

```sh
docker compose run --rm livesearch-bridge admin init --name "Ada" --email ada@example.com --workspace team
printf '%s' "$STOREFRONT_KEY" | docker compose run --rm -T livesearch-bridge admin credentials create --name shop-key --key-stdin
docker compose run --rm livesearch-bridge admin users list
```

`-T` is needed when piping a key in. Verify the image signature first ([docker](docker.md#verify-before-you-run)).

## systemd

A dedicated system user, one writable directory, the key in a file only that user can read:

```sh
sudo useradd --system --home-dir /var/lib/livesearch-bridge --shell /usr/sbin/nologin livesearch
sudo install -d -o livesearch -g livesearch -m 0700 /var/lib/livesearch-bridge
sudo install -d -m 0755 /etc/livesearch-bridge
openssl rand -base64 32 | sudo install -o livesearch -g livesearch -m 0400 /dev/stdin /etc/livesearch-bridge/master.key
```

```ini
# /etc/livesearch-bridge/env
LB_DB_PATH=/var/lib/livesearch-bridge/livesearch-bridge.db
LB_MASTER_KEY_FILE=/etc/livesearch-bridge/master.key
LB_SERVE_HOST=127.0.0.1
LB_SERVE_PORT=8787
LB_SERVE_ALLOWED_HOSTS=livesearch.example.com
LB_TRUST_PROXY=true
```

```ini
# /etc/systemd/system/livesearch-bridge.service
[Unit]
Description=livesearch-bridge team server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=livesearch
Group=livesearch
EnvironmentFile=/etc/livesearch-bridge/env
ExecStart=/usr/local/bin/livesearch-bridge serve
Restart=on-failure
RestartSec=3
TimeoutStopSec=15

# Filesystem: read-only everywhere except the state directory.
ProtectSystem=strict
ReadWritePaths=/var/lib/livesearch-bridge
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
UMask=0077

# Privileges.
NoNewPrivileges=true
CapabilityBoundingSet=
AmbientCapabilities=
LockPersonality=true
RestrictSUIDSGID=true
RestrictRealtime=true
RestrictNamespaces=true
SystemCallArchitectures=native
SystemCallFilter=@system-service

# Kernel and network surface.
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
ProtectProc=invisible
ProcSubset=pid
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now livesearch-bridge
sudo systemd-analyze security livesearch-bridge     # the exposure score; lower is tighter
journalctl -u livesearch-bridge -f                   # the JSON log lines
```

- `ExecStart` needs an absolute path to the CLI, and its `#!/usr/bin/env node` line needs `node` on systemd's `PATH`
  (`/usr/local/bin:/usr/bin`). With a Node installed elsewhere, write `ExecStart=/opt/node/bin/node
  /opt/node/lib/node_modules/livesearch-bridge/dist/index.mjs serve`.
- Do **not** add `MemoryDenyWriteExecute=true`: V8 needs writable and executable memory and the server will not start.
- Run admin commands as the same user and with the same files, so created files keep the right owner:
  `sudo -u livesearch bash -c 'set -a; . /etc/livesearch-bridge/env; exec livesearch-bridge admin users list'`.
- `DynamicUser=yes` with `StateDirectory=livesearch-bridge` and `LoadCredential=master.key:/etc/livesearch-bridge/master.key`
  (then `LB_MASTER_KEY_FILE=%d/master.key`) is a fine alternative if you never run admin commands on the host; the local
  CLI cannot open a database owned by a user that exists only while the service runs, so use the remote admin target
  (`--server` with a token) instead.

## Reverse proxy

The proxy terminates TLS, passes the original `Host`, and sets `X-Forwarded-For`. In the server:

- `LB_SERVE_ALLOWED_HOSTS=livesearch.example.com` (the name clients use, with a port only if it is not 443). The server
  refuses any other `Host` with `403`, which is what stops DNS rebinding. `/healthz` ignores this check.
- `LB_TRUST_PROXY=true` **only** when every request comes through a proxy you run: the failed-login throttle then
  counts the last `X-Forwarded-For` hop, which the proxy appended. With it on and the port reachable directly, a client
  could pick its own address, and the throttle and rate limits lose their meaning. The last hop must be an IP address,
  or the connection address is used instead; IPv6 clients are counted by their /64.
- Leave `LB_SERVE_ALLOWED_ORIGINS` empty. MCP clients are not browsers; no CORS header is ever sent.

Caddy (certificates are automatic; it replaces a client-supplied `X-Forwarded-For`):

```
# Caddyfile
livesearch.example.com {
	encode zstd gzip
	header Strict-Transport-Security "max-age=31536000"
	request_body {
		max_size 1MB
	}
	reverse_proxy 127.0.0.1:8787
}
```

nginx (certificates from your own tooling):

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name livesearch.example.com;

    ssl_certificate     /etc/ssl/livesearch.example.com/fullchain.pem;
    ssl_certificate_key /etc/ssl/livesearch.example.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000" always;

    client_max_body_size 1m;

    location / {
        proxy_pass         http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Forwarded-For   $remote_addr;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }
}

server {
    listen 80;
    server_name livesearch.example.com;
    return 301 https://$host$request_uri;
}
```

`$remote_addr` (rather than `$proxy_add_x_forwarded_for`) makes the proxy ignore whatever the client sent. If another
proxy or a CDN sits in front of this one, the last hop is that proxy's address: either configure it to be the one that
appends the client address, or accept that the throttle then sees one address.

Check from outside: `curl -fsS https://livesearch.example.com/healthz`; a request with a wrong `Host`, sent straight to
the port, gets `403`.

## Sign-in and the panel

To let people sign in with a browser, put the server behind TLS (see above), set `LB_PUBLIC_URL` to the public origin,
register `{LB_PUBLIC_URL}/auth/callback/{provider}` at the provider, and set the provider's variables
([settings](configuration.md#sign-in-and-the-panel-serve-and-the-worker)). The public host is accepted automatically
(you do not need it in `LB_SERVE_ALLOWED_HOSTS`). Keep client secrets in files:

```
LB_PUBLIC_URL=https://bridge.example.com
LB_GITHUB_CLIENT_ID=Iv1.example
LB_GITHUB_CLIENT_SECRET_FILE=/run/secrets/lb-github-secret   # mode 0600
```

Then bind the first owner with `livesearch-bridge admin setup-code` and `/auth/setup`
([how](admin.md#signing-in-to-the-panel)). The panel and the sign-in pages send their own security headers; a reverse
proxy must not add `Cache-Control` or CSP changes to `/admin` and `/auth`, and must forward `Host` and `Origin` as the
browser sent them.

To let claude.ai, the Claude mobile apps and other OAuth clients connect without a device token, add `LB_OAUTH=on` (and
the client metadata hosts you trust); see [OAuth](oauth.md). The proxy must forward `/.well-known/*` and `/oauth/*`
unchanged.

## Backups

The state is one SQLite file in WAL mode. **Do not copy the `.db` file while the server runs**: recent writes live in
the `-wal` file beside it, and a copy without it can be missing them or be inconsistent. Use SQLite's own snapshot, which
is safe on a live database and produces one self-contained file:

```sh
# with the sqlite3 command line tool
sqlite3 "$LB_DB_PATH" ".backup '/var/backups/livesearch-bridge/livesearch-bridge-$(date +%F).db'"
# or, the same result as plain SQL
sqlite3 "$LB_DB_PATH" "VACUUM INTO '/var/backups/livesearch-bridge/livesearch-bridge-$(date +%F).db'"
```

Without the `sqlite3` tool, Node 24 does the same (this is also what CI runs):

```sh ci
mkdir -p "$STATE_DIR/backup"
BACKUP="$STATE_DIR/backup/livesearch-bridge-$(date +%F).db"
node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.LB_DB_PATH);
db.exec("PRAGMA busy_timeout = 5000");
db.prepare("VACUUM INTO ?").run(process.argv[1]);
db.close();
' "$BACKUP"
ls -l "$BACKUP"
```

With Docker, use the image's own Node against the volume (the backup goes to a directory you mount):

```sh
docker run --rm --entrypoint /nodejs/bin/node \
  -v livesearch-bridge_lb-data:/data -v "$PWD/backup:/backup" -e LB_DB_PATH=/data/livesearch-bridge.db \
  ghcr.io/mhidalgo-lab/livesearch-bridge:0.3.0 \
  -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.env.LB_DB_PATH);d.prepare("VACUUM INTO ?").run("/backup/lb.db");d.close()'
```

(`docker volume ls` shows the real volume name: compose prefixes it with the project name. The container's user must be
able to write `./backup`: `chown 65532` it.)

Rules for backups:

1. **The backup needs the master key.** It holds sealed storefront keys; without the key that sealed them they cannot be
   opened and must be entered again. Back the key up separately, somewhere other than the database backups (a password
   manager or a secrets vault), so that one stolen backup does not carry both halves.
2. A backup also holds user names and emails, grants, token hashes and the audit log. Keep it mode `0600`, encrypt it at
   rest (disk, or `age`/`gpg` before it leaves the host), and expire it on the schedule you promise for deleted data.
   Run `umask 077` before taking it.
3. Run it from cron or a systemd timer at least daily, and before every upgrade or key rotation.
4. **Test a restore**, so you know it works before you need it. A restore is: stop the server, put the file at
   `LB_DB_PATH` with the right owner and mode, **delete any old `livesearch-bridge.db-wal` and `-shm` beside it** (they
   belong to the database you replaced), start the server and check `/readyz`. Revocations and deletions made after
   the backup come back with it: revoke those tokens again.

A restore test you can run anywhere, against a copy and never the live file:

```sh ci
LB_DB_PATH="$BACKUP" livesearch-bridge serve 2>> "$STATE_DIR/serve.log" &
RESTORE_PID=$!
for _ in $(seq 1 100); do
  curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/healthz" > /dev/null 2>&1 && break
  sleep 0.1
done
curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/readyz"; echo
kill "$RESTORE_PID"
wait "$RESTORE_PID" || true
LB_DB_PATH="$BACKUP" livesearch-bridge admin users list
```

## Key rotation

Rotate the master key on a schedule you choose, and at once if it may have been read by someone who should not have it
(then also replace the storefront keys at their source: re-sealing protects the database from now on, it cannot
un-copy a database someone already took). Order matters, because a running server only knows the keys it started with:

1. **Back up** (above).
2. Make the new key and put it **first**, keeping the old one after it. The first key seals, every key opens.
3. **Restart the server** so it holds both keys. (If you re-seal first, the running server meets values sealed with a key
   it does not have and fails those workspaces until it restarts.)
4. Run `livesearch-bridge rotate-keys` (`--batch-size N` if you want smaller batches). It re-seals every stored key under
   the first key, can be interrupted and repeated, and reports `checked`, `resealed`, `skipped`, `conflicts` (changed
   while it ran) and `failed`. It ends with a scan of every stored key against the first key only, and exits `1`,
   telling you to keep the old key, unless none remains.
5. Make sure every running server was restarted with the new key first (step 3; a server still on the old key seals new
   credentials with it, so run `rotate-keys` again if one did). Then remove the old key and **restart** again. Startup, and `/readyz`, refuse a database that holds
   a value sealed with a key that is not configured, so a mistake here shows at once.
6. Keep the old key with the old backups until those backups expire: a restored backup needs the key that sealed it.

```sh ci
cp "$STATE_DIR/master.key" "$STATE_DIR/master.key.previous"
openssl rand -base64 32 > "$STATE_DIR/master.key.new"
cat "$STATE_DIR/master.key.new" "$STATE_DIR/master.key.previous" > "$STATE_DIR/master.key"
livesearch-bridge serve 2>> "$STATE_DIR/serve.log" &
SERVER_PID=$!
for _ in $(seq 1 100); do
  curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/healthz" > /dev/null 2>&1 && break
  sleep 0.1
done
livesearch-bridge rotate-keys
```

The new key is now first and everything is sealed with it. Drop the old key and restart:

```sh ci
kill "$SERVER_PID"
wait "$SERVER_PID" || true
mv "$STATE_DIR/master.key.new" "$STATE_DIR/master.key"
livesearch-bridge serve 2>> "$STATE_DIR/serve.log" &
SERVER_PID=$!
for _ in $(seq 1 100); do
  curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/healthz" > /dev/null 2>&1 && break
  sleep 0.1
done
curl -fsS "http://127.0.0.1:${LB_SERVE_PORT:-8787}/readyz"; echo
kill "$SERVER_PID"
wait "$SERVER_PID" || true
```

The key file may hold one key per line, or `LB_MASTER_KEY` may hold them comma separated. Lose the master key and the
stored storefront keys cannot be recovered: enter them again with `admin credentials set-key`. Users, workspaces, grants
and the audit log are unaffected.

The admin read tools (ADR-0020) use a separate credential, an **admin key pair** (API key and PKCS#8 RSA private key),
that only an owner can store and attach to a scope: see [Admin key pairs](admin.md#admin-key-pairs-owners-only). It is
sealed like a storefront key, so `rotate-keys` and a backup cover it too.

To replace one storefront key (not the master key): `printf '%s' "$NEW" | livesearch-bridge admin credentials set-key
shop-key --key-stdin`.

## Upgrades

Migrations run when `serve` starts and only move forward; there is no downgrade. A database written by a newer version
makes an older build refuse to start. So:

1. Read the [upgrade notes](upgrading.md) and the release notes (`apps/cli/CHANGELOG.md`).
2. **Back up.** That backup is your rollback.
3. Install the new version (`npm install -g livesearch-bridge@X.Y.Z`, or change the image tag, ideally by digest after
   `cosign verify`) and restart. Stop the old process first: two servers must not share one database file.
4. Check `/readyz` (`schema` means the migrations have not been applied) and the log for `serving`.
5. To roll back: stop, restore the backup file (and delete the stale `-wal` and `-shm`), start the old version.

A one-off `livesearch-bridge admin ...` command also applies pending migrations to the database it opens.

## Checklist

- [ ] Master key in a `0400` file or a secret, not in the image, a flag or the database directory's backups.
- [ ] `LB_SERVE_ALLOWED_HOSTS` set to your public name; `LB_TRUST_PROXY=true` only behind the proxy.
- [ ] Port bound to loopback (or a private network); TLS at the proxy; `/healthz` reachable from the monitor.
- [ ] Backups run, are encrypted, and a restore has been tested; the master key is backed up elsewhere.
- [ ] If sign-in is on: `LB_PUBLIC_URL` is the real `https:` origin, client secrets are in files, `LB_LOGIN_ALLOW_*` is set, and token sign-in stays off unless you need it.
- [ ] Admin-scope tokens are kept for admin work only (never in an agent configuration); members get `mcp` tokens, minted
      by an admin (90 days by default), and grants.
- [ ] Logs go to the platform's collector; nothing secret is in them ([logging](../security/logging.md)).
