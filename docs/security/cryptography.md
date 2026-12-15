# Cryptographic inventory

Everything in `serve` that encrypts, hashes, signs or draws random numbers. All primitives come from WebCrypto
(`crypto.subtle`, `crypto.getRandomValues`), which Node, Workers and browsers share (ADR-0004); no cryptographic
dependency is bundled. The server does **not** terminate TLS: put a reverse proxy in front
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
| C11 | Image signing | Keyless cosign signature by digest from the release workflow (verify the exact identity, the workflow on `main`), SBOM and SLSA provenance. The runtime tree is installed from the pnpm lockfile. Build time, not runtime | GitHub OIDC | `release.yml`, [Docker guide](../guide/docker.md) | n/a |
| C12 | Transfer bundle (ADR-0016) | AES-256-GCM, fresh 96-bit random nonce, associated data `livesearch-bridge-transfer:v1` (format and version); the plaintext is the exported data as JSON, including the opened storefront keys | A fresh random 32-byte **transfer key** per export (unpadded base64url, 43 characters), not derived from the master key | `packages/auth/src/transfer.ts`, `packages/http-app/src/admin/transfer.ts` | One use: written to a separate new file (mode 0600 where the platform has modes; on Windows only the folder's permissions protect it) or shown once on stderr; delete it and the bundle after the import |
| C13 | Credentials after an import | C1 again: opened from the bundle, sealed under the target's first master key with associated data `lb:v1:storefront-key:{recordId}` | The target's master key | `transfer.ts` (`importBundle`) | As C1 |

## Random sources

| Use | Source | Where |
|---|---|---|
| Nonces, token prefix and secret | `crypto.getRandomValues` | `seal.ts`, `tokens.ts` |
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
| Bootstrap secret (Worker) | A Worker secret; on the operator's machine only in the file they chose | The `LB-Bootstrap-Secret` header for the request; compared as a hash in constant time |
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
- **Storefront key**: `admin credentials set-key` (sealed again with a new nonce, status reset, checked).
- **Device token**: revoke and create; `revoke-all` for a user.
- **No other key exists**: no signing key, no session secret, no TLS key in this process.

## Limits worth knowing

- AES-GCM with random 96-bit nonces is safe for up to about 2^32 seals per key; a server seals a few dozen values in its
  life, and `rotate-keys` seals each row once.
- A database file plus the master key opens every stored storefront key. Treat backups as carrying both halves if the
  key sits next to the file ([data protection](data-protection.md)).
- A process that is compromised while running holds the master key ring and the opened keys of in-flight requests in
  memory. The design limits what a leak of the file alone gives, not what code execution gives.
