# ADR-0024: Discovery without credentials, and the OS keychain

- Status: Accepted (2026-12-23)
- Date: 2026-12-23

## Context

Registries and clients start a server to see what it offers before anybody gives it a key (P9-08). An unconfigured
server showed one tool. Keys on stdio come from the environment, which usually means a client configuration file in
plain text (P9-05, pending decision 5). Phase 9 also adds a `doctor` that talks to a team server (P9-10).

## Decision

### Discovery without credentials (stdio)

- When the data space id or the storefront key is **missing** (tenant or view id on Commerce Optimizer), the server
  starts and lists the tools, prompts and resources its settings select. Every tool call and every read that needs a
  scope fails with `LB_CONFIG_MISSING`, naming what is missing, before anything is validated or sent. Completion
  suggests nothing.
- Admin and write tools are never offered in this state.
- Only missing credentials do this. A malformed or contradictory setting still fails at startup, checked as if the
  missing values were there.
- With `LB_CONFIG` nothing changes: a reference to a variable that is not set still fails startup.

### OS keychain (stdio)

- Opt-in, per key: `LB_API_KEY_KEYCHAIN` and `LB_ADMIN_API_KEY_KEYCHAIN`, or `apiKeyKeychain` in a scope, in
  `defaults` or in an `admin` block of the YAML file. The value is an entry name; the entry lives under the service
  `livesearch-bridge`. The admin private key stays a file.
- The system's own tool reads it: `secret-tool` (Linux), `security` (macOS), Windows PowerShell 5.1 (the user's
  PasswordVault). Started by absolute path with an argument array, no shell, 15 seconds and 4 KiB at most, error output
  discarded. The script for PowerShell is a constant; the name reaches it in an environment variable. No native module,
  no new dependency. The server only reads: people store keys with the OS tool.
- **Precedence:** a readable entry wins over the variable (with a warning when both are set). When the entry cannot be
  read, the variable is used if it is set (with a warning). Otherwise the key is missing: setup mode for the storefront
  key from the environment; a startup error for the admin key and for a YAML scope that names no `apiKey` reference.
- `doctor` prints where each key came from, never the key. `serve` and the Worker do not read a keychain.

### `doctor --remote`

`doctor --remote <workspace URL>` sends `initialize`, `tools/list` and `whoami` with the token in `LB_REMOTE_TOKEN`
(never an argument). https, or http on loopback; no redirect followed; answers capped at 1 MiB; everything the server
says is cleaned before it is printed. Exit codes: 0 ok, 1 other failure, 2 usage, 3 unreachable, 4 not a bridge,
5 unauthorized, 6 not found.

## Consequences

- Hard rule 4 names the keychain as a configured credential source. Hard rule 7 also allows the URL a person gives to
  `doctor --remote`.
- A server that lists its tools looks configured until the first call; the call says what to set.
- A keychain protects a key from being written into files, not from other programs of the same user: they can run the
  same system tool.
- A locked keyring can delay the start by up to 15 seconds.
