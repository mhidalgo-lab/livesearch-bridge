# Cryptographic inventory

Everything in the team server and the command line that encrypts, hashes, signs or draws random numbers. The primitives
come from WebCrypto (`crypto.subtle`, `crypto.getRandomValues`), which Node, Workers and browsers share (ADR-0004), with
one exception: the command line uses Node's scrypt for config bundles (C24). `jose` (C18) verifies tokens on top of
WebCrypto. The server does **not** terminate TLS: put a reverse proxy in front
([self-hosting guide](../guide/self-hosting.md)). Outbound requests to Live Search use HTTPS through the platform.

## Algorithms and keys

| # | What | Algorithm and parameters | Key or input | Where | Rotation |
|---|---|---|---|---|---|
| C1 | Storefront keys at rest | AES-256-GCM, 128-bit tag, fresh 96-bit random nonce per seal, associated data `lb:v1:{kind}:{recordId}` (so a sealed value cannot be moved to another record or kind) | A 32-byte master key | `packages/auth/src/seal.ts` (`seal`, `open`) | Re-seal under a new key with `rotate-keys` (below) |
| C2 | Master key ring | Keys are imported as non-extractable `CryptoKey`s; the first seals, every one opens | `LB_MASTER_KEY` (comma separated) or `LB_MASTER_KEY_FILE` (one per line), base64 or base64url of exactly 32 bytes, at most 16 keys, no duplicates | `packages/auth/src/keyring.ts`, `apps/cli/src/serve-config.ts` | By the operator, see below |
| C3 | Master key id (`kid`) | First 8 hex characters of SHA-256 of the raw key. Identifies a key without revealing it; written into every sealed value | The master key | `packages/auth/src/keyring.ts` | Changes with the key |
| C4 | Sealed value format | `v1.{kid}.{nonce base64url}.{ciphertext+tag base64url}`, at most 16 384 characters | | `seal.ts` | `v1` is the format version; a new format is a new prefix and a migration |
| C5 | Device tokens | `lbt_{prefix}_{secret}`; prefix 8 characters of base32 from random bytes (`byte & 31`, uniform), secret 32 random bytes (256 bits) in base64url | WebCrypto random | `packages/auth/src/tokens.ts` (`generateToken`) | Tokens carry a scope (`mcp` or `admin`, stored in `device_tokens.scope`; it selects the surface a token reaches, it is not part of the secret). Tokens expire (90 days by default, at most 365); revoke and issue a new one |
| C6 | Device token storage | SHA-256 of the whole token, lower-case hex, stored with the public prefix. No salt or slow hash: the input is 256 random bits, so a dictionary or brute force has nothing to work with | The token | `tokens.ts` (`hashToken`) | With the token |
| C7 | Token comparison | Constant-time comparison of the two digests (length folded in); also run for unknown prefixes so timing does not tell a valid prefix from an invalid one | | `tokens.ts` (`constantTimeEqual`, `authenticate`) | n/a |
| C8 | Key fingerprint | First 8 bytes (16 hex characters) of SHA-256 of a key, never shown to anyone. Used in cache keys and as the limiter id of a pass-through key (`pass-through:{fingerprint}`); the audit row keeps its first 8 hex characters | A storefront key | `packages/core/src/secret.ts` (`Secret.fingerprint`), `packages/http-app/src/passthrough.ts` | n/a |
| C9 | Response cache key | Document name, credential id, key fingerprint, scope fingerprint, endpoint and variables joined; used as an in-memory map key, not hashed for security | | `packages/core/src/graphql/client.ts` (`cacheKey`) | n/a (memory only) |
| C10 | Customer group hash | SHA-1 of the group id, because the Live Search header requires it. Not a security use | | `packages/core/src/livesearch/scope.ts` | n/a |
| C11 | Image signing | Keyless cosign signature by digest from the shared release workflow, `mhidalgo-lab/bridge-release` (verify that identity and this repository), SBOM and SLSA provenance. The runtime tree is installed from the pnpm lockfile. Build time, not runtime | GitHub OIDC | `release.yml`, [Docker guide](../guide/docker.md) | n/a |
| C12 | Transfer bundle (ADR-0016) | AES-256-GCM, fresh 96-bit random nonce, associated data `livesearch-bridge-transfer:v1` (format and version); the plaintext is the exported data as JSON, including the opened storefront keys | A fresh random 32-byte **transfer key** per export (unpadded base64url, 43 characters), not derived from the master key | `packages/auth/src/transfer.ts`, `packages/http-app/src/admin/transfer.ts` | One use: written to a separate new file (mode 0600 where the platform has modes; on Windows only the folder's permissions protect it) or shown once on stderr; delete it and the bundle after the import |
| C13 | Credentials after an import | C1 again: opened from the bundle, sealed under the target's first master key with associated data `lb:v1:storefront-key:{recordId}` (`lb:v1:admin-key-pair:{recordId}` for an admin key pair, ADR-0020, whose sealed plaintext is the JSON of its API key and private key) | The target's master key | `transfer.ts` (`importBundle`) | As C1 |
| C13b | Personal scope keys (ADR-0018) | C1 again with associated data `lb:v1:member-scope:{recordId}`; opened only to build the owner's scopes for a call or to check the key | The master key | `packages/auth/src/access.ts` (`buildScopes`), `packages/http-app/src/admin/routes.ts` | Re-sealed by `rotate-keys` and the scheduled job together with the credentials; the person replaces the key itself |
| C14 | Session cookie secret (ADR-0017) | 32 random bytes in base64url; only its SHA-256 (lower-case hex) is stored in `sessions.hash`, looked up by that hash. No salt or slow hash: the input is 256 random bits | WebCrypto random | `packages/auth/src/identity/session.ts` | A session lives 30 minutes idle and 12 hours absolute (configurable), at most 5 per user; sign-out and role changes revoke |
| C15 | Session CSRF token | 32 random bytes in base64url, stored with the session, compared in constant time against the `_csrf` form field. Sign-in pages (no session yet) use a double-submit token in the `lb_form` cookie | WebCrypto random | `session.ts`, `packages/http-app/src/csrf.ts` | With the session |
| C16 | Login transaction | `state` and the binding value are 32 random bytes each; the row keeps their SHA-256. The PKCE verifier (S256) and the OIDC nonce are sealed with the key ring (C1, kind `login`, associated data the row id). Consumed once (delete that must remove exactly one row), 10 minutes | WebCrypto random, master key | `packages/auth/src/identity/login.ts` | Expires; removed at use |
| C17 | Setup code | `lbs_` plus 32 random bytes in base64url; stored as SHA-256, valid 30 minutes by default (5 to 120), one use (claimed by an update in the batch that binds the identity) | WebCrypto random | `packages/auth/src/identity/setup.ts` | Expires or is used |
| C18 | ID token and assertion verification | `jose` (the only added runtime dependency): asymmetric algorithms only (`none` and HMAC refused, so a public key can never act as a secret), `iss`, `aud`, `exp` and `nonce` checked, 60 s clock skew, JWKS from the provider's own host cached 10 minutes with a 30 s refetch cooldown | Provider public keys | `packages/auth/src/identity/jwt.ts` | The provider rotates its keys; the cache follows |
| C19 | OAuth access and refresh tokens (ADR-0019) | `lba_` / `lbr_` + 8 random base32 characters (prefix, public) + 32 random bytes in base64url; only the prefix and the SHA-256 of the whole token are stored (`oauth_tokens`), looked up by prefix with a constant-time digest comparison that also runs for unknown prefixes | WebCrypto random | `packages/auth/src/oauth/tokens.ts`, `packages/http-app/src/oauth/bearer.ts` | Access 1 hour; refresh rotates on every use, 30 days idle, never past the connection's 90 days; within 10 seconds of a rotation one replay gets a fresh pair; any other reuse revokes the connection. A prefix collision retries once with new tokens |
| C20 | OAuth authorization code | 32 random bytes in base64url; stored as SHA-256 with the client, user, workspace, exact redirect URI, resource and the PKCE challenge; consumed once (a delete that must remove exactly one row), 2 minutes | WebCrypto random | `tokens.ts`, `packages/http-app/src/oauth/routes.ts` | Expires or is used; a second use revokes its connection |
| C21 | PKCE (clients of this server) | `S256` only: the SHA-256 of the 43 to 128 character verifier, base64url, compared with the stored challenge | WebCrypto digest | `packages/auth/src/oauth/pkce.ts` | Per authorization |
| C22 | OAuth client secret (DCR confidential clients) | 32 random bytes in base64url, shown once in the registration answer; only its SHA-256 is stored (`oauth_clients.secret_hash`), compared in constant time on the digests (HTTP Basic or `client_secret` form field) | WebCrypto random | `packages/auth/src/oauth/client-auth.ts` | Until the client is deleted |
| C23 | Monitor webhook (ADR-0022) | Secret: `whsec_` plus 32 random bytes in base64url, shown once. Signature: HMAC-SHA-256, keyed by that text, over `{timestamp}.{body}`, hex, `v1=`. URL and secret are sealed together (C1, kind `monitor-webhook`, bound to the monitor id) | WebCrypto random, master key | `packages/http-app/src/monitors/webhook.ts`, `packages/http-app/src/admin/monitors.ts` | The manager replaces the secret; `rotate-keys` and the scheduled job re-seal |
| C24 | Config bundle with keys (ADR-0026) | AES-256-GCM, fresh 96-bit nonce, the whole header as associated data; the key is scrypt (N 2^17, r 8, p 1; on opening N 2^15 to 2^18, r 8, p at most 2, checked before anything is derived) of the passphrase in NFKC with a fresh random salt | A passphrase of at least 12 characters | `packages/auth/src/transfer.ts`, `apps/cli/src/admin/passphrase.ts` | One use: delete the bundle after the import |
| C25 | Admin API request token (ADR-0020) | JWT signed with RS256 (RSASSA-PKCS1-v1_5, SHA-256), claims `iat` and `exp` only, 5 minutes; the private key is imported as a non-extractable `CryptoKey` | The RSA private key of the Services Connector key pair, at least 2048 bits (a smaller one is refused at import, `MIN_ADMIN_KEY_BITS`) | `packages/core/src/admin/signer.ts` | Key and token are cached in memory per credential and key fingerprint; replace the key pair in the Commerce admin |
| C26 | Approval of a write (ADR-0021) | A 16-byte random nonce; the change keeps its SHA-256. The list a change was made for is compared by SHA-256 before the write | `Random.bytes` of the host | `packages/core/src/writes/` | With the change, 30 minutes |

## Random sources

| Use | Source | Where |
|---|---|---|
| Nonces, token prefix and secret, session secrets, CSRF tokens, `state`, binding values, setup codes, OAuth tokens, codes, client ids and secrets | `crypto.getRandomValues` | `seal.ts`, `tokens.ts`, `identity/*` |
| Record ids, request ids (UUID v4), tool request ids, envelope ids | `Random.bytes` of the host: `webCryptoRandom` (`crypto.getRandomValues`) in `serve`; a fixed source in tests | `packages/core/src/context.ts` (`uuidV4`, `webCryptoRandom`), `apps/cli/src/serve.ts` |
| Retry jitter | `Math.random` (timing only, not a secret) | `packages/core/src/graphql/client.ts` |

## Who holds which secret, and for how long

| Secret | At rest | In memory |
|---|---|---|
| Master key | Wherever the operator keeps it, preferably a file or Docker secret (`serve` and the admin CLI warn if group or other can read it); an environment variable also shows in `docker inspect` and the process environment. Never in the database, never in a log | Imported as a non-extractable `CryptoKey` at startup; the base64 text is in the process environment or read once from the file |
| Storefront key (stored credential) | Sealed (C1) in `credentials.sealed`; `credentials.hint` holds its last four characters | Opened per request into a `Secret` (redacts itself in `toString`, JSON and inspect), kept only for that request's `ScopeSet` |
| Storefront key (pass-through) | Nowhere | The `LB-Api-Key` header value, wrapped in `Secret`, for one request |
| Device token | Only its SHA-256 and prefix (C6) | The verified request header, for the request |
| Transfer key | In a 0600 file the operator chose, or shown once on stderr; never in the bundle, the database, a log or an argument | In memory during an export (generated) or an import (read from the file, a prompt or the `LB-Transfer-Key` header) |
| Session cookie secret | Only its SHA-256 (C14) in the database; the browser holds the secret in an `HttpOnly` cookie | The cookie value for the request |
| Identity-provider client secret | The environment (`LB_*_CLIENT_SECRET`, or a 0600 file through `LB_*_CLIENT_SECRET_FILE` on `serve`), a Worker secret on a Worker. Never in the database | Wrapped in `Secret`, used in the token request only |
| Setup code | Only its SHA-256 (C17); the code is shown once to whoever created it | The form body of `POST /auth/setup` (never a URL), until the callback consumes it |
| Bootstrap secret (Worker) | A Worker secret; on the operator's machine only in the file they chose | The `LB-Bootstrap-Secret` header for the request; compared as a hash in constant time |
| OAuth access and refresh tokens, authorization codes, client secrets | Only their SHA-256 (C19, C20, C22); the client holds the tokens and its secret | The request header or form field, for the request |
| Opened storefront keys during a move | Plain only inside the sealed bundle | Export: all credentials at once; import: all credentials at once until the batch is written (a bundle holds at most a few hundred) |

## Rotation

- **Master key** (ADR-0015, [guide](../guide/self-hosting.md#key-rotation)): put the new key first and keep the old one
  after it, restart, run `livesearch-bridge rotate-keys` (re-seals in batches, one audit row per batch; a row is
  rewritten only if it is still the value that was read, and a lost race is reported as a conflict), read its final
  scan (it checks every stored value against the first key only), make sure every running server was restarted with the
  new key first, then remove the old key and restart. Startup refuses to run if a stored value
  names a `kid` no configured key has, and `/readyz` reports `keys` for that condition and when a stored value does not open (one value per key id is decrypted, cached for 60 s). A compromised master key
  also needs the storefront keys themselves rotated at the source: re-sealing does not change what an attacker who
  copied the old database and key already holds.
- **Personal scope key**: the owner of the scope replaces it under My access (`PUT /me/scopes/{id}/key`, recent sign-in).
- **Storefront key**: `admin credentials set-key` (sealed again with a new nonce, status reset, checked).
- **Device token**: revoke and create; `revoke-all` for a user.
- **Session**: sign out (or `DELETE /admin/v1/sessions/{id}`); disabling a user or changing a role ends every session of the user.
- **Identity-provider client secret**: replace it at the provider and in the environment, restart.
- **OAuth connection**: revoke it in "Connected apps" (the person) or on the OAuth screen (owners and admins), or the client calls `/oauth/revoke`; disabling the user revokes all of theirs. Deleting a registered client revokes its connections. There is no signing key: OAuth tokens are random values looked up by hash.
- **Admin key pair**: replace it in the Commerce admin, then store the new one (the panel or `PUT /admin/v1/admin-credentials/{id}/key` on the team server, the file on stdio). It is the only signing key this process uses (C25).
- **No other key exists**: no signing key of our own and no TLS key in this process. Sessions are random values looked up by hash, not signed cookies, so there is no session signing key to rotate.

## Limits worth knowing

- AES-GCM with random 96-bit nonces is safe for up to about 2^32 seals per key; a server seals a few dozen values in its
  life, and `rotate-keys` seals each row once.
- A database file plus the master key opens every stored storefront key. Treat backups as carrying both halves if the
  key sits next to the file ([data protection](data-protection.md)).
- A process that is compromised while running holds the master key ring and the opened keys of in-flight requests in
  memory. The design limits what a leak of the file alone gives, not what code execution gives.
