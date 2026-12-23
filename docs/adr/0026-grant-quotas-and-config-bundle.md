# ADR-0026: Per-grant quotas and the encrypted config bundle

- Status: Accepted (2026-12-23)
- Date: 2026-12-23

## Context

A workspace's daily quota (ADR-0009) is shared: one person or one looping client can use all of it. And scopes could be
moved only as part of a whole database into an empty one (`admin export`, ADR-0016), not between a YAML file, a running
`serve` and a running Worker.

## Decision

### Grant quotas

- A grant may carry `dailyQuota` (upstream requests per UTC day, null = none), next to the workspace's. An attempt must
  fit both. They are checked and counted in one batch (one D1 query, ADR-0016), so concurrent calls pass neither and a
  refusal by one counts against neither.
- Use is counted per **workspace and user** (`grant_usage`), not per grant id, so removing a grant and giving it again
  the same day does not reset it. It is counted without a quota too, in the end-of-call batch. Deleting the user or the
  workspace removes its rows; they follow the audit retention.
- Everybody sees their own use; owners and administrators see everyone's. Grants that hold `writes` or `admin` are
  already the owner's (ADR-0021); changing the daily quota of a person who holds either anywhere is too,
  and so is setting one or removing a grant that has one. An administrator can still disable that person.

### Moving scopes

- One document, `livesearch-bridge-scopes`, names scopes and their credentials. `POST /config/export` and
  `/config/import` (owner, recent sign-in, audited) read and write it. Import validates everything, then writes one batch.
- **A server never returns a key.** Keys are exported only by the command line on the local database, only into the
  transfer envelope (version 2): AES-256-GCM, a key from scrypt (N=2^17, r=8, p=1) of a passphrase, fresh salt and
  nonce, the header as associated data, parameters bounded on open. scrypt is memory-hard, which nothing in WebCrypto is;
  it runs on the command line only, so no Worker spends CPU on it.
- A name that exists is refused unless `replace` is asked. A replaced key must not be shared with a scope outside the
  document.
- **Privileged settings are never switched on by an import.** Admin key pairs are exported, sent and attached only when
  asked (`--with-admin-keys`, `withAdminKeys`). "Allow writes" is never set; it is removed from a replaced scope whose
  configuration, credential or admin key changes. A replaced scope whose configuration or credential changes loses its
  admin key pair unless one is given.
- A YAML import resolves `${VARIABLE}` once, on the command line; the server keeps the sealed key, not the reference. A
  YAML export writes references, never keys.

## Consequences

- No new environment variable, tool or hard rule. `whoami` reports the grant quota and use.
- With a workspace quota alone, attempts are counted against the workspace as before and against the user at the end of
  the call, so the number of queries does not change.
- A Worker cannot export its keys for another host: the owner supplies them there. Allowing it over the API would turn
  one stolen owner token into every key.
- Personal scopes (ADR-0018), workspaces and grants do not move with `scopes export`.
