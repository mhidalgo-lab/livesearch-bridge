# Testing

| Layer | Where | Runs in |
|---|---|---|
| Unit: documents, scope, client, output, paging | `packages/core/test/*.test.ts` | `pnpm test` |
| Tools over in-memory MCP | `packages/core/test/tools.test.ts`, `catalogue.test.ts`, `hostile.test.ts` | `pnpm test` |
| CLI: config, snippets, stdio e2e (child process) | `apps/cli/test` | `pnpm test` |
| Repository scripts | `scripts/test` | `pnpm test` |
| Built CLI against the fake on loopback | `scripts/smoke-stdio.ts` | `pnpm build && pnpm smoke:stdio` |
| Packed tarball installs and runs | `scripts/check-package.ts` | `pnpm check:package` |
| Live sandbox, read-only | `live/*.live.test.ts` | `pnpm test:live` (manual) |

## The fake

`packages/core/test/harness/fake-livesearch.ts` answers the documents by operation name over a synthetic outdoor-gear
catalog (`catalog.ts`): tents, a Search-only sleeping bag, a configurable rain jacket, a stove visible only to
customer group 2, a product not visible individually, one without view data, one out of stock. Options inject
failures (`status`, `failFirst`, `retryAfter`) and hostile text (`poison`). It records every request, so tests can
assert which operations ran.

Keep fixtures synthetic: no real store names, codes, attributes or products.

## Hostile text

`hostile.test.ts` poisons every product string with a canary and a forged envelope marker, calls every tool, and
asserts that the canary only appears inside envelope blocks and that the forged marker was neutralised. A new tool
must be added to its list.

## Live suite

Needs a sandbox data space you may read:

```sh
LB_LIVE_ENVIRONMENT_ID=… LB_LIVE_API_KEY=… [LB_LIVE_ENVIRONMENT=sandbox] [LB_LIVE_STORE_VIEW_CODE=…] [LB_LIVE_SKU=…] pnpm test:live
```

It uses `live/readonly-fetch.ts`, which only allows POSTed queries to the fixed Live Search hosts. Assertions are
about shape; nothing a store returns is printed. Against a client's sandbox, run it only locally. `live.yml` (manual)
is for a dedicated demo sandbox and stays unconfigured until one exists.
