# Versioning, support and deprecation policy

> **livesearch-bridge is below 1.0.** The promises on this page start with version 1.0.0, which is not released yet. What
> applies until then is in [Before 1.0](#before-10).

What a version number promises, how long a deprecated name keeps working, and which versions get security fixes. To
move from one version to another, see [upgrading](upgrading.md). The reasons are in
[ADR-0027](../adr/0027-public-contract.md).

## The policy in short

| | Before 1.0 (today) | From 1.0 |
|---|---|---|
| Breaking changes | In a minor version (0.10, 0.11), marked **Breaking** in the release notes | Only in a major version (2.0.0, 3.0.0) |
| Something deprecated keeps working | Until the release its notice names | Until the next major version, and for at least **6 months** |
| Bug fixes | The latest version | The latest minor version |
| Security fixes | The latest version | The latest minor version, and the previous one for **3 months** after a new minor is released |

### Before 1.0

- A minor version can break any part of the contract below. The release notes mark it **Breaking** and say what to do, and
  so do the [upgrade notes](upgrading.md).
- A patch version breaks nothing, except for security.
- Where keeping the old name is easy, it is deprecated first. There is no minimum period.
- Fixes, including security fixes, are released for the latest version only. Upgrade to get them.

## Version numbers from 1.0

livesearch-bridge follows [Semantic Versioning](https://semver.org/). One number covers everything released together:
the npm package (stdio, `serve`, the commands), the Docker image and the Worker built from the matching `vX.Y.Z` tag.

- **Patch** (`1.2.3` to `1.2.4`): bug and security fixes and dependency updates.
- **Minor** (`1.2` to `1.3`): new features and deprecations. May add a database migration, which runs by itself.
- **Major** (`1` to `2`): may remove what was deprecated and change the contract below.

**The exception is security.** Closing a vulnerability may need a stricter default, a refused input or a removed field in
a patch, without a deprecation period. The release notes and the advisory say so.

## What the contract covers

These are the rules from 1.0. The parts are the same before it.

| Part | May happen in a minor version | Only in a major version |
|---|---|---|
| **Tools** | A new tool | Removing or renaming one, moving it to another group, or a read tool that starts to write |
| **Tool arguments** | A new optional argument, a wider range, a new accepted value | Removing or renaming one, a new required one, a narrower range, another default |
| **Tool results** (`structuredContent` and `_meta`) | A new field, a new value of a status | Removing or renaming a field, another type, `null` where there was none |
| **Error codes** (`LB_*`) | A new code | Removing or renaming one, or giving it another meaning |
| **Prompts and resources** | A new prompt, resource or optional argument | Removing or renaming one |
| **Settings** (`LB_*` variables, Worker settings, keys of the `LB_CONFIG` file) | A new one that changes nothing while unset | Removing or renaming one, or another default that changes behaviour |
| **Commands** (names, options, documented exit codes, `--json` output) | A new command, option or field | Removing or renaming one, or giving it another meaning |
| **Admin API** (`/admin/v1`) | A new route, optional request field or answer field | Removing or renaming one, a new required field, another success status |
| **HTTP addresses** (`/mcp/{workspace}`, `/healthz`, `/readyz`, the OAuth endpoints) and pass-through headers | A new one | Removing or renaming one |
| **Database** (SQLite, D1) | A migration that keeps your data | Dropping support for upgrading from a published version |
| **Files you exported** (`admin export`, `admin scopes export`) | A new version of the format | Refusing a file that 1.0 or later wrote |
| **Node.js** | A new line; dropping one that is past its end of life | Dropping a line that is still maintained |

### What it does not cover

- **Text written for people and models**: tool descriptions, the text of a result, notes, hints, log lines, the panel, and
  command output without `--json`. Scripts should read `structuredContent`, the error code in
  `_meta["livesearch-bridge/error"]` and `--json`.
- **The declared cost of a tool** and the size limits of its output. A tool may need more Live Search requests than
  before; the release notes say so, because `LB_CALL_BUDGET` can hide it.
- **What Live Search returns.** Adobe can change its API, its data and its limits at any time. When that forces a change
  in a tool, it is released as soon as needed and described in the release notes.
- **Settings for tests** (`LB_TEST_ENDPOINT`, `LB_LIVE_*`), the packages inside the bundle, and anything the documentation
  calls experimental.

A client must accept fields and values it does not know: they are additions.

### After an upgrade, reconnect your clients

The server does not tell connected clients that its tool list changed. A client sees new tools and arguments once it
connects again; a stdio server is replaced when the client restarts it.

## Deprecations

A deprecated name works exactly as before until it is removed. You learn about it in these places:

1. The **release notes**, in a line that starts with `Deprecated:` and names the replacement and the removal release.
2. For a **setting, a key of the configuration file or an option**: a warning when stdio or `serve` starts, when a Worker
   isolate boots, and a `Deprecated:` line in `livesearch-bridge doctor`. Only the name is shown, never its value.
3. For a **tool or an argument**: its description says so first. For the **admin API**: `deprecated: true` in the
   [OpenAPI document](../reference/admin-api.openapi.json).
4. The table below and the [upgrade notes](upgrading.md).

After its removal, a setting or an option is unknown, and an unknown one stops the start with a message that names it. So
a setting that was removed is never ignored silently.

### Current deprecations

| Name | Use instead | Deprecated in | Removed in |
|---|---|---|---|
| None | | | |

## Security fixes

Before 1.0, a fix is released for the latest version only. From 1.0 it will be a patch of the latest minor version and,
while the previous minor is supported, a patch of that one too. How to report a vulnerability: [SECURITY.md](../../SECURITY.md).

## For contributors

`apps/cli/test/fixtures/contract.json` records the contract, and a test compares every build with it.

- **You added something.** The test asks you to record it: run `pnpm contract:update` and commit the file.
- **You removed or narrowed something.** The test names it, and `pnpm contract:update` refuses. Keep the old form working
  and deprecate it. `pnpm contract:update --breaking` records a break that is
  meant: before 1.0 in a minor version, from 1.0 only in a major one.
- **Deprecate a setting, key or option.** Add an entry to `DEPRECATED_CONFIG` (`packages/core/src/deprecations.ts`) and
  keep the name in the list of accepted settings. Once the version reaches `removedIn`, a test fails until the name and
  the entry are both gone.
- **Changesets.** A deprecation is a `minor` changeset starting with `Deprecated:`. A break is a `minor` one starting with
  `**Breaking**:` before 1.0, and a `major` one from 1.0.
- **A migration that was released never changes.** `released-migrations.test.ts` holds a checksum of each; add those of a
  new release there.

What a tool returns is recorded by calling it against the fake Live Search, so the test sees the fields those calls
produce. When a new sample call shows a type that was possible all along, record it with `--breaking` and say so in the
pull request. The test does not see a change of meaning, the accepted values and defaults of settings, or the HTTP addresses:
those are for the reviewer.
