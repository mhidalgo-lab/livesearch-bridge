# Scheduled jobs on Cloudflare

The Worker has one cron trigger, `0 * * * *` (every hour, UTC), set in `apps/worker/wrangler.jsonc`. Each run
does two things, in this order. The step that writes the Cloudflare guide (P4-10) takes this note in.

## What runs

**Audit purge.** Deletes audit rows older than `LB_AUDIT_RETENTION_DAYS` (default 90, at most 3650). A run deletes batches of
1 000 until none are left, or until it has spent 20 batches (20 000 rows) or 20 seconds; then it reports `partial` with
`more=possible`, and the next runs clear the rest.

**Master-key re-seal.** While any stored credential is sealed under a key other than the first one in `LB_MASTER_KEY`,
each run re-seals up to 100 of them under the first key. This is what `livesearch-bridge rotate-keys` does locally, in
slices. To rotate: put the new key first, keep the old one after it (`new,old`), deploy, and wait. Do not remove the old
key until the audit log shows a `job.rotate-keys` row with `remaining=0`; with 250
credentials that is three runs, about three hours at most. Then drop the old key and deploy again.

## Reading the result

Every job that did something, or failed, writes one audit row with action `admin`, no user, and the name
`job.audit-purge` or `job.rotate-keys`:

| `outcome` | Meaning |
|---|---|
| `ok` | Did its work. `target` holds counts, for example `deleted=500 retentionDays=90` or `resealed=100 conflicts=0 failed=0 remaining=150`. |
| `partial` | The purge stopped at its per-run budget with rows left (`more=possible`), or some records could not be opened (`failed`) or changed while the job ran (`conflicts`). Conflicts clear on the next run; `failed` does not, and repeats every run until you fix the record or delete the credential. |
| `error` | The job could not run. `target` is `failed=boot` when the Worker could not boot (the log line `boot failed` says why), otherwise `failed=` and the error class. |

A run with nothing to do writes nothing. Look at the rows with `GET /admin/v1/audit?action=admin` or in the
dashboard's Worker logs (`scheduled job` lines carry the same counts).

## Testing it

`wrangler dev --test-scheduled`, then `curl "http://localhost:8787/__scheduled?cron=0+*+*+*+*"`.
