# ADR-0020: Admin read tier

- Status: Accepted (2026-12-20)
- Date: 2026-12-20

## Context

ADR-0006 planned three credential tiers: storefront, admin read and admin write. ADR-0010 kept the `admin` group
reserved until the admin surface was understood. The admin spike (P0-04, `spikes/livesearch-admin/RESULTS.md`,
`docs/RESEARCH.md` "Admin API") answered how it works:

- One endpoint per gateway: `POST https://commerce.adobe.io/search-admin/graphql` and
  `https://commerce-beta.adobe.io/search-admin/graphql`. Which gateway answers with data depends on the key pair the
  data space was registered with (production or sandbox Services Connector keys), not on the space's type.
- The credential is the Services Connector key pair: an API key and an RSA private key. Each request carries the
  API key (`x-api-key`), the data space id (`magento-environment-id`), the three store scope headers and an RS256
  JWT signed with the private key (`x-gw-signature`, no prefix). There is no token exchange. The gateway checks the
  signature and `exp`, and no other claim.
- The key pair **can write** (11 mutations) and no read-only credential exists.
- The key pair **reaches every data space of its Commerce project**: the environment id selects a space, it does not
  limit access.
- Errors are opaque: a bad signature, the wrong key pair, an expired token and a missing header all get the same
  HTTP 403. A wrong environment passes the gateway and fails per field on HTTP 200.
- Reads: synonyms, search rules, category rules, facet configuration (two forms), attribute metadata, query and store
  configuration, and search analytics. No catalog sync status.

The owner decided (2026-12-20) to use the store's existing key pair, not a separate project, with the bridge
enforcing read-only and pinning the environment itself; to allow the credential on stdio and on stored workspaces of
the team server; to sign only our own minimal claims; and to report revenue in search analytics as the service gives
it.

## Decision

### Group and kind

- The `admin` group becomes registrable. Its tools are `kind: 'read'` like every other tool. The registry still
  refuses `writes` and every kind but `read` (hard rule 9 is amended: "the `writes` group is reserved").
- `admin` stays out of `DEFAULT_GROUPS`: it is opt-in on stdio (`LB_GROUPS`) and per workspace on the team server.
- An admin tool is offered to a caller only when the `admin` group is enabled **and** at least one of the caller's
  scopes has an admin credential. A call on a scope without one fails with `LB_INPUT_INVALID` naming the scope and
  saying how to configure it.

### Credential

- `AdminCredential`: the API key (`Secret`), the private key (`Secret`, PKCS#8 PEM, RSA) and `gateway`
  (`production` or `sandbox`: which key pair this is, so which gateway to call; default `production`). It is attached
  to a Catalog Service or Live Search scope as `admin`. Commerce Optimizer scopes cannot have one.
- It is a separate field from the storefront `apiKey` and a separate type. The storefront client never reads it; the
  admin client never reads the storefront key. Each client accepts only documents of its own API (`defineDocument`
  marks admin documents), at the type level and at run time.
- Never a tool argument, never logged, never echoed: `hint()` only. `whoami` shows whether a scope has one and its
  gateway.
- **stdio**: `LB_ADMIN_API_KEY`, `LB_ADMIN_PRIVATE_KEY_FILE` (path to the PEM; the file is read once at start, a
  warning when group or others can read it) and `LB_ADMIN_GATEWAY`. In a config file, per scope:
  `admin: { apiKey: ${ENV}, privateKeyFile: path, gateway }`. The key itself is never a config value.
- **Team server**: stored workspaces only. A new credential kind `admin-key-pair` is sealed with the key ring
  (kind `admin-key-pair`, bound to the credential row id), holding both secrets. Only the owner may create, replace or
  delete one and attach it to a workspace scope. Pass-through workspaces and member personal scopes refuse it.
  Every change is audited.

### Requests

- Endpoint: fixed in `endpoints.ts` (`adminEndpointFor(gateway)`), one per gateway, nothing else (hard rule 7 is
  unchanged: these are fixed hosts). The live suite's allowlist includes them only when an admin credential is set.
- Headers: `Content-Type`, `Accept`, `User-Agent`, `X-Request-Id`, `x-api-key`, `x-gw-signature`,
  `Magento-Environment-Id` (the scope's configured id), `Magento-Website-Code`, `Magento-Store-Code`,
  `Magento-Store-View-Code`. **The environment id comes from configuration only**: no admin tool takes an environment
  or data space argument, so the credential's project-wide reach is pinned to the configured spaces.
- JWT: header `{ alg: RS256, typ: JWT }`, claims `{ iat, exp: iat + 300 }`, our own only. Signed with WebCrypto
  (core stays web-only). The imported `CryptoKey` (non-extractable) and the signed token are cached per credential in
  `SharedServices`, keyed by credential id and key fingerprint; a token is reused until 60 s before its `exp`. Neither
  is ever logged.
- Read-only: admin documents are made with `defineDocument` (one named query, variables only, no mutations), and the
  admin client checks again that the operation is a query before sending.
- Budget, retries, limiter, response cap and redirect policy are the storefront client's (ADR-0009); admin requests
  use the admin credential's own limiter id.
- Errors: HTTP 403 maps to `LB_UPSTREAM_FORBIDDEN` with a hint listing the causes the gateway does not tell apart
  (key pair and private key mismatch, wrong gateway, clock skew, data space not in the project). On HTTP 200, field
  errors are always read: `Unknown environment` and `Authorization failed` map to `LB_UPSTREAM_REJECTED` with our own
  explanation (wrong environment id; data space registered under the other gateway's key pair). Upstream text stays
  inside the envelope.

### Tools (phase 7)

`list_synonyms`, `list_merchandising_rules`, `get_merchandising_rule`, `explain_query_rules`, `get_facet_config`,
`get_search_performance`; `diagnose_product_visibility` and `diagnose_facet` read admin data when the group is
enabled for the caller. Catalog sync status (P7-08) is dropped: the admin API does not expose it.
Every name, description, rule condition, synonym term and shopper query from the admin API is upstream text, inside
the envelope (ADR-0008). Search analytics, revenue included, is reported as the service gives it, with its window.

## Consequences

- The bridge now holds, when configured, a credential that can change every data space of a Commerce project. The
  threat model treats it as a new, higher-value asset (T56) and lists the controls above.
- A leaked admin credential is a store-level incident, not a bridge one: the guides say to rotate it in the Commerce
  admin (Services Connector) and where.
- Adobe may start checking more JWT claims; the error hint names that cause, and a fix release would add them.
- Writes remain out of scope (ADR-0010): no mutation document can be defined, and the admin client refuses one.

## Amendment (2026-12-21): who sees admin data, and a key of its own

The owner decided that **deciding who sees admin data is the owner's alone** on the team server, and that a private key
file readable by group or others on stdio stays a warning (no refusal).

- A grant with `groups: null` means every group of the workspace **except `admin`**. The admin group reaches a person
  only when the grant names it, so enabling `admin` on a workspace later does not extend its existing grants (the
  resolver, `grantGroups` in `packages/auth/src/access.ts`, is the one place that decides).
- Owner only (403 for an administrator, our message): giving a grant the `admin` group or changing a grant that has it
  (before or after the change); replacing the scopes of a workspace that has the group, or adding or removing a scope
  that has an admin key pair on any workspace; deleting a scope that has an admin key pair. An administrator still
  manages every other grant, workspace and scope.
- The admin API key must differ from the storefront API key of its scope: refused at configuration load on stdio, and on
  the team server when attaching a key pair, replacing either key or changing the scope's storefront credential
  (compared by fingerprint).
- The admin client sends only documents `defineDocument` made (an identity check), in addition to the query check.
- An admin URL's path may use only `A-Za-z0-9._~/-`; links go in structured content only.
