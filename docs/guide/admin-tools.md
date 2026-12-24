# Admin tools: merchandising rules, synonyms, facets and search analytics

The opt-in `admin` tool group reads what the storefront key cannot: the synonyms and merchandising rules in force, the
facets configured in the Live Search admin, and search analytics. With it, "why is this SKU pinned for *lamp*?" gets an
answer from the rules themselves instead of a guess from the result list. These tools only read; approved changes are a separate opt-in, the
[writes guide](writes.md). Decisions:
[ADR-0020](../adr/0020-admin-read-tier.md); what was observed about the API: [RESEARCH](../RESEARCH.md#admin-api).

This page is about the **tools and their credential**. Managing the team server (users, workspaces, the panel) is
[admin](admin.md), which is a different thing with a similar name.

## Read this first: what the key pair can do

The credential is the Commerce project's **Services Connector key pair** (an API key and an RSA private key). Adobe
offers no read-only form of it:

- It **can write**: the admin API has mutations for synonyms, rules, facets and configuration.
- It **reaches every data space of the Commerce project**, not only the one you configure: the environment id selects
  a space, it does not limit access.

The admin tools never send a mutation (the client that reads refuses one), and only [writes](writes.md), off by
default and approved by a person, sends any. The bridge also pins the environment: no tool takes an environment argument, only the id in your configuration is ever sent. That
protects you from this server's mistakes, not from the key pair leaking. Anyone who holds the files can do more than
the bridge does. So:

- Keep the private key in a file only you can read (`chmod 600`), outside any repository.
- Use the admin group only where you need it (a person's laptop, one workspace), not as a default.
- If the key pair may have leaked, rotate it in the Commerce admin (see [Rotating a key pair](#rotating-a-leaked-key-pair)).

## Get the key pair

1. In the Commerce admin open **Services Connector** (the page where the store was connected to Commerce services).
2. Use the key pair of the environment the data space was registered with. The page has **production** and **sandbox**
   key pairs; the data space only answers to the one it was registered with (see [the gateway](#the-gateway)).
3. The private key is shown **once**, when the pair is created. Save it to a file straight away. If you did not, you
   cannot read it again: create a new pair, and remember that anything else using the old one must switch.
4. The file must be an RSA key in **PKCS#8** form: its first line names a `PRIVATE KEY` (and not an `RSA PRIVATE KEY`
   or `ENCRYPTED PRIVATE KEY`). If the first line has `RSA` in it, convert it. The key must have at least 2048 bits:

```sh
openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem
chmod 600 key.pkcs8.pem
```

## Set it up on stdio

Environment variables (an MCP client `env` block, or the plugin's settings):

```sh
LB_GROUPS=core,search,catalog,diagnostics,admin
LB_ADMIN_API_KEY=<the Services Connector API key>
LB_ADMIN_PRIVATE_KEY_FILE=/home/me/.config/lb/admin-key.pkcs8.pem
LB_ADMIN_GATEWAY=production        # or sandbox; see below
```

Or in the YAML config file, per scope (the key is an environment reference, never a literal; the private key is only a
path):

```yaml
scopes:
  shop:
    environmentId: 0a1b2c3d-0000-0000-0000-000000000000
    apiKey: ${LB_API_KEY}
    admin:
      apiKey: ${LB_ADMIN_API_KEY}
      privateKeyFile: /home/me/.config/lb/admin-key.pkcs8.pem
      gateway: production
```

The server reads the file once at start and warns on stderr when group or others can read it. The key file and the API
key go together: one without the other stops startup with a message naming the missing one. Settings are in
[configuration](configuration.md#admin-credential).

Check it: `livesearch-bridge doctor` says whether each scope has an admin credential and which gateway (never a value),
and `whoami` lists the same and, when admin tools are missing, why. The admin tools are offered only when the `admin`
group is on **and** a scope has a credential. A Commerce Optimizer scope cannot have one.

In the Claude Code plugin, the settings **Tool groups**, **Admin API key**, **Admin private key file** and **Admin
gateway** do the same; leave them empty to keep the admin group off. The plugin also has `/ls-merch` for ranking
questions.

## Set it up on the team server

Stored workspaces only, and **owners only**: admins and members cannot create, replace, delete or attach the key pair,
change the configuration of a scope that has one, or enable the `admin` group on a workspace. Pass-through workspaces
(where each request brings its own storefront key) refuse it, and so do members' personal scopes. The key pair is stored
sealed under the master key, with both secrets in one value, and nothing returns it afterwards (lists show the gateway
and the last four characters of the API key). Every change is audited without secrets.

In the panel (owner): **Credentials, Add an admin key pair**, then on the scope page the **Admin credential** card to
attach it, then enable the `admin` group on the workspace. Pick a scope to check it against when adding: one signed
read-only request tests the pair and the gateway. Through the API:

```sh
POST /admin/v1/admin-credentials            {name, apiKey, privateKey, gateway, probe?: {scope}}
PUT  /admin/v1/scopes/{id}/admin-credential {credentialId}
```

Details, the audit rows and the rest of the endpoints are in [admin](admin.md#admin-key-pairs-owners-only). A grant can
narrow the workspace's groups for one person, so someone with a grant that leaves out `admin` does not get these tools.

Who may read admin data is the owner's decision: a grant with no groups (`groups: null`) gets every group of the
workspace **except** `admin`, and the owner names `admin` in a person's grant to give it. Administrators can do the
rest of the grant and workspace work but cannot give or change an admin grant, change the scopes of a workspace that has
the group (or move a scope that has a key pair), or delete such a scope. Turning the group on for a workspace does not
extend its existing grants: name it in each grant that should have it. An admin API key equal to the storefront key is
refused.

## The gateway

There is one admin endpoint per gateway: production (`commerce.adobe.io`) and sandbox (`commerce-beta.adobe.io`).
`LB_ADMIN_GATEWAY` (or `gateway`) picks the one that **the key pair was created for**. It is not the type of the data
space: a data space registered with the sandbox key pair answers on the sandbox gateway whatever it is used for. A wrong
choice does not say so plainly: the service answers `Authorization failed` for the data space. The bridge turns that into
a hint that names this cause: try the other gateway.

## When it does not work

The gateway answers an HTTP 403 with no explanation for several different faults, so `LB_UPSTREAM_FORBIDDEN` lists them
all. Check, in this order:

| Cause | How to tell | Fix |
|---|---|---|
| Wrong gateway | `Authorization failed` for the data space | Set the other `LB_ADMIN_GATEWAY` |
| API key and private key are from different pairs | Always 403, including `doctor`'s check | Copy both from the same pair in the Services Connector |
| Clock skew | 403 that comes and goes, or only on one machine; the token lives five minutes | Fix the clock (NTP); on WSL, resync it after sleep |
| The data space is not in this Commerce project | `Unknown environment` on a field, or 403 | Check `LB_ENVIRONMENT_ID` against the project the key pair belongs to |
| Key revoked or replaced in Commerce | Worked before, 403 now | Take the new pair from the Services Connector |
| Adobe began checking more claims | 403 with everything above right | Update livesearch-bridge; open an issue with `whoami` output |

Other symptoms: admin tools missing from the tool list (`whoami` says why: group off, no credential on any scope,
Optimizer scope, or a tool whose cost is above the call budget); `LB_INPUT_INVALID` naming a scope with no credential
(pass another `scope`, or add one); startup refusing the private key (not PKCS#8, encrypted, not RSA, or fewer than 2048 bits).

## Rotating a leaked key pair

A leaked key pair is a store incident, not a bridge one. In the Commerce admin, **Services Connector**: create a
new key pair for the affected environment (check there that the old one stops working) and save the new private key at once. Then replace it
wherever the bridge uses it: edit the key file and `LB_ADMIN_API_KEY` for stdio, or **replace the key** on the stored
credential (panel or `PUT /admin/v1/admin-credentials/{id}/key`) on the team server. The storefront API key is a separate
credential and is not affected. Also look for changes you did not make: the bridge made none, but whoever had the key could.

## The tools

| Tool | Example question |
|---|---|
| `list_synonyms` | "Is *sleeping bag* a synonym of *quilt*? Show every synonym group with *jacket*." One-way and equivalent groups are told apart. Paged. |
| `list_merchandising_rules` | "Which search rules are active? Which rules act on SKU TENT-2P?" Conditions, pin, bury, boost and hide actions, schedule and status; search rules or category rules. 1 request for search rules (the default), 2 for all, up to 10 when category rules are filtered by SKU. |
| `get_merchandising_rule` | "Show the rule with id *rule-1* in full", or the rule of a category path: SKU actions with slots, timeframe, boost. |
| `explain_query_rules` | "Why is SKU TENT-2P first for *lamp*? Why is GLOW-OK missing?" The active rules and synonym groups that apply to the phrase, beside the live rank of each SKU they act on. 3 requests. |
| `get_facet_config` | "Which facets are configured, in what order? Are any on attributes that are not filterable?" Also lists filterable attributes with no facet. |
| `get_search_performance` | "What did shoppers search in November, and what found nothing?" Totals, popular products with revenue, zero-result terms and the most frequent terms, for a window. |

`diagnose_product_visibility` and `diagnose_facet` also read admin data when the caller holds the admin group and the
scope has a credential (a rule that hides or buries the SKU, a facet with no configuration); otherwise their requests
and output are exactly as before. Their worst-case cost is then 10 and 8 requests (see the
[tool reference](../reference/tools.md)), so a low `LB_CALL_BUDGET` can hide them.

The MCP prompts `explain-product-ranking`, `review-merchandising-rules`, `review-search-performance` and
`audit-facet-config` start these checks from a client's prompt picker. They are listed only to callers who have the
admin tools they use.

## What is approximate

The admin API is not publicly documented, so some behaviour is inferred and the tools say so:

- **Rule matching.** `explain_query_rules` compares a rule's conditions (equals, contains, starts with, ends with) with
  the phrase after Unicode (NFKC) normalising, trimming and ignoring case; AND needs every condition, OR any. A
  condition with an empty value is unknown. `list_merchandising_rules`, `explain_query_rules` and
  `diagnose_product_visibility` use the same judgement; a SKU is compared the same way (ignoring case, space and width). The service's own normalisation
  (stemming, synonyms, accents) is not known, so a rule can apply that the tool does not show, or the reverse. Default
  and preview rules, unrecognised statuses, conditions or joins, and rules without conditions are reported as
  **unknown**, never as applying. `diagnose_product_visibility` reports such a rule that acts on the SKU as an unknown
  check (not a pass and not a fail). Synonyms are shown as context only: conditions are not expanded with them.
- **Timeframes.** The text format of a rule's start and end is not documented. A timeframe the tool cannot parse makes
  the rule's schedule unknown, and it is not treated as applying. Read as: `YYYY-MM-DD` or a date and time with an
  optional `Z` or offset; a time without a zone is UTC on every runtime; a date-only end covers that whole day (UTC),
  and the end is inclusive. "Now" is this server's clock.
- **Pin slots.** Whether slot numbers start at 0 or 1 is not documented: compare a pin's slot with the live rank
  carefully.
- **Analytics.** Figures (searches, click-through, conversion, zero-result rate, revenue) are reported as the service
  gives them, for the window shown. `to` is exclusive and the days are UTC. Data is kept for about twelve months. The
  window is the dates you give (default: the last 30 days): read the window the answer states for each list.
- **No sync status.** The admin API does not expose catalog sync or indexing status, so there is no tool for it; check
  it in the Commerce admin.

## Safety of what comes back

Rule names and descriptions, synonym terms, notes and the queries shoppers typed are text written by editors and the
public. They arrive inside `<untrusted-data>` blocks like product text, and the prompts and skills tell the model to
treat them as data. Revenue and shopper queries are new data in the conversation: use the admin group only where sending
them to the model is acceptable. See the [threat model](../THREAT_MODEL.md) (T56 and the data-exposure rows).
