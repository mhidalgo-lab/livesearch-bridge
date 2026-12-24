# ADR-0027: The public contract from 1.0

- Status: Accepted (2026-12-24)
- Date: 2026-12-24

## Context

Scripts, grants, client configurations and agents depend on names and shapes this project defines. AGENTS.md calls tool
names, arguments, output shape and environment names a public contract, but nothing says what else belongs to it, how
long an old name lives, or which versions get fixes, and only a reviewer would notice a break. An unknown `LB_*` setting
stops the start (ADR-0011), so removing a name without notice takes a working server down.

## Decision

- **Semantic Versioning from 1.0.** The contract then breaks only in a major version, except where closing a
  vulnerability needs it. Until 1.0.0 a minor version may break it, marked in the release notes, and only the latest
  version gets fixes. 1.0.0 waits for the outside security review (P10-02) and the checks with real clients (P6-08).
- **The owner's periods, from 1.0** (2026-12-24): a deprecated name works until the next major and for at least 6 months;
  security fixes go to the latest minor, and to the previous minor for 3 months.
- **What it covers** is the table in `docs/guide/versioning.md`: tools, arguments, structured results, error codes, prompts,
  resources, settings, commands, the admin API, addresses and headers, database upgrades and exported files. Text for
  people and models, declared costs and Live Search's own behaviour are not part of it.
- **Deprecate, then remove**: from 1.0 in a major, before it in a later minor. Users read the periods in the policy and in
  SECURITY.md.
- **One registry of deprecated configuration names** in core. stdio, `serve`, the Worker and `doctor` report the names in
  use, never a value. A test fails when an entry's removal release arrives, and when a listed name is no longer accepted.
- **The contract is recorded in the repository** (`apps/cli/test/fixtures/contract.json`), read from the code that serves
  it. The comparison knows directions: inputs may only accept more, outputs may only say more. What it does not
  understand counts as a break. Additions are recorded by a command, which refuses breaks unless told that they are meant.
- **Released migrations are fixed by checksum.** The storage contract upgrades from every schema version on SQLite and
  D1; with the checksums, those are the schemas the releases shipped.

## Alternatives

- *Declared output schemas for every tool.* A stronger promise about results, but they would be sent with `tools/list`,
  which has a size budget, and clients validate against them. Observing the results costs clients nothing. It sees only
  what the sample calls produce.
- *Aliases that are accepted forever.* No removals, but every alias of a security setting is one more path to review.
- *Warnings that show the old value.* Easier to act on, but the value may be a key.

## Consequences

- A pull request that touches the contract shows it in the diff of one file.
- A rename costs an alias, a registry entry and a wait for the next major.
- Supporting the previous minor means backporting security fixes to a release branch. The release workflow publishes from
  `main` only, so this needs a change there before the first backport.
- The six months are not checked by a test: whoever prepares a major checks the dates of the releases that deprecated
  something.
