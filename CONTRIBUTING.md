# Contributing

Thanks for helping. Read [AGENTS.md](AGENTS.md) first: its hard rules apply to every change.

## Setup

Node 24 or newer and pnpm (the version in `package.json` `packageManager`; `corepack enable` picks it up).

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

No Live Search account is needed: tests run against `FakeLiveSearch`, an in-memory fake with a synthetic catalog.
If you have a sandbox you may read, see `docs/dev/testing.md` for the live suite.

## Pull requests

- One topic per pull request, with tests. New tools follow `docs/dev/tool-conventions.md` and need behaviour tests,
  a hostile-text case and router eval cases.
- Conventional Commit titles (`feat:`, `fix:`, `docs:` …).
- Add a changeset (`pnpm changeset`) for anything users of the npm package would notice.
- Regenerate generated files when you change their source: `pnpm docs:tools`, `node scripts/release.ts sync-version`.

## Developer Certificate of Origin

Every commit must be signed off (`git commit -s`), certifying the [Developer Certificate of Origin
1.1](https://developercertificate.org/): you wrote the change or have the right to submit it under the project's
license. CI checks for the `Signed-off-by` trailer.

## No third-party material

This is an open-source project. Do not add names, identifiers, store codes, attribute names, data, screenshots or
documents from any employer, client or private project, even as examples. Use the synthetic outdoor store in the
test harness. If you maintain private term lists, put them in `.denylist.local` (gitignored, one term per line):
the pre-commit hook and `pnpm lint` refuse files that contain them. CI does not have these lists, so maintainers
also review pull requests for private references.

## Code of conduct

[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
