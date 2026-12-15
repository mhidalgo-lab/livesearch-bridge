---
"livesearch-bridge": minor
---

Add `livesearch-bridge admin export` and `admin import` for moving a `serve` database to a Cloudflare Worker (or another
empty database) without typing storefront keys again. `export` writes an encrypted bundle (AES-256-GCM under a fresh
transfer key, written to a separate 0600 file or shown once on stderr); `import --url` sends it to the Worker's
bootstrap endpoint, `import --local` writes an empty local database. Device tokens keep working and credentials are
re-sealed under the target's master key. Secrets are read from files, the environment or a hidden prompt, never from
arguments.
