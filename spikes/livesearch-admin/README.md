# P0-04: admin API spike

Adobe's public documentation describes the storefront GraphQL, but not the admin surface behind the Live Search
screens of the Commerce admin (synonyms, merchandising rules, facets, performance). This spike finds out how that
surface is reached and what it can read, without writing anything. It runs on the owner's machine (pending decision
1 of phase 0): nothing here runs in CI.

## Step 1: discover (offline)

You need an Adobe Commerce install with the Services Connector and Live Search modules (`composer install` done).

```sh
node spikes/livesearch-admin/discover.ts /path/to/install/vendor
```

It reads only these modules: `services-connector`, `services-id`, `saas-*`, `data-services`, `live-search*` and the
catalog sync admin. It writes `discovery.local.json` with names only:

- the Adobe API hosts;
- GraphQL URL paths;
- the header names the modules send;
- the files that sign JWTs, and the claim names near that code;
- GraphQL operation names and their root fields.

The first run also writes `recipe.local.json`. Complete it from the discovery and the signing code it points to:

- the API key, environment and signature header names;
- a prefix such as `Bearer ` if the signature needs one;
- the claim templates. `{{now}}` and `{{now+300}}` become epoch seconds.

Both files are gitignored.

## Step 2: probe (online, read-only)

```sh
chmod 600 /path/to/private-key.pem
LB_SPIKE_ADMIN_ENDPOINT=https://<host from the discovery>/<graphql path> \
LB_SPIKE_ADMIN_ENVIRONMENT_ID=<sandbox data space id> \
LB_SPIKE_ADMIN_API_KEY=<the Services Connector public API key> \
LB_SPIKE_ADMIN_PRIVATE_KEY_FILE=/path/to/private-key.pem \
node spikes/livesearch-admin/probe.ts > spikes/livesearch-admin/results.local.md
```

Use a **sandbox** data space. Credentials come only from the environment and the key file, never from arguments.
Every request goes through `adminReadonlyFetch` (`guard.ts`), which refuses:

- any URL other than the configured endpoint, which must be https on `*.adobe.io` or `*.adobe.com`;
- any method other than POST;
- any document that is not a read-only query.

Redirects are not followed.

The probe:

1. tries no credential, then the API key with the environment id, then the signed request;
2. records the response header names;
3. introspects the schema: query fields, mutation names (never called) and the types that look like synonyms, rules,
   facets, analytics or sync.

Optionally, write read queries from the introspection into `queries.local.graphql`, one operation per `query`, with
small page sizes. Then add `--queries spikes/livesearch-admin/queries.local.graphql` before the `>` redirect. The
probe records only each answer's shape (field names, array lengths), never values.

To save the full admin schema for the contract test (P7-02), add `--schema`. It writes Adobe's types, fields and
arguments, never store data, to `scripts/fixtures/search-admin-schema.json.gz`. Review it before committing.

## Step 3: record

The probe prints its report on stdout; the command above saves it as `results.local.md` (gitignored). Copy the
answers into `RESULTS.md`: behaviour only, never ids, keys, codes or data. Then the admin read tier ADR (P7-01) can
be written from it.

## Step 4: write probe (online, writes)

`write-probe.ts` answers how the mutations behave (phase 8). It **writes**, so run it only on a testing data space
whose owner agreed. It uses the variables of step 2 and `LB_SPIKE_BACKUP_FILE`, a path outside the repository: the
backup holds store data.

```sh
node spikes/livesearch-admin/write-probe.ts backup      # first: saves every list, refuses to overwrite a backup
node spikes/livesearch-admin/write-probe.ts synonyms    # adds one synthetic group, then sends the saved list
node spikes/livesearch-admin/write-probe.ts rules       # the same with one INACTIVE search rule
node spikes/livesearch-admin/write-probe.ts category    # one category rule on a SKU that does not exist, then deletes it
node spikes/livesearch-admin/write-probe.ts check       # compares with the backup
node spikes/livesearch-admin/write-probe.ts restore     # sends the saved synonyms and search rules
```
