# Security inventories

Three lists of what the team server (`serve`) does with secrets, logs and data, for people who run it, review it or
audit it. They describe the code as it is; the [threat model](../THREAT_MODEL.md) says what each measure is for.

| Inventory | Answers |
|---|---|
| [Cryptography](cryptography.md) | Which algorithms, keys, nonces, hashes and random sources exist, where they are used and how they rotate |
| [Logging](logging.md) | Which log lines exist, which fields they carry, what is never logged and where it goes |
| [Data protection](data-protection.md) | Which table and column holds which class of data, how long it stays, how to back it up, what deletion does |

Beside them, [OpenSSF Best Practices](best-practices.md) holds the prepared answers for the badge and the Scorecard result.

Keeping them true: a change that adds a cipher, a hash, a random source, a log line, a table or a column updates the
matching inventory in the same pull request (the checklist in `docs/dev/` and `AGENTS.md` already asks for a threat
model update when a change adds risk). Each entry names the file to read, so a reviewer can check it in a minute.

Scope: the stdio server has no inventory of its own. Its secrets are the storefront key (T2) and, when configured, an
admin key pair (T56), read from the environment, a file or the OS keychain (T69). It stores something only when writes
are on: the changes, in a file of the user (T66).
