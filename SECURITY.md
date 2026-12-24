# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
[Report a vulnerability](https://github.com/mhidalgo-lab/livesearch-bridge/security/advisories/new) form (also a button on
the repository's Security tab). Do not open a public issue.

Include what you found, how to reproduce it and what an attacker could do with it. You will get an answer within
7 days. Fixes for confirmed issues are released as soon as they are ready, with credit if you want it.

## Supported versions

Only the latest released version receives security fixes while the project is below 1.0.

## Scope

In scope: the `livesearch-bridge` npm package and everything in this repository, in particular:

- leaking a configured API key (logs, tool output, errors, client snippets);
- catalog text escaping the `<untrusted-data>` envelope or forging its markers;
- requests to hosts other than the fixed Live Search endpoints (SSRF), or following redirects;
- unbounded upstream requests, memory or output from one tool call.

Out of scope: Adobe's services themselves (report those to Adobe), and findings that need control of the user's
MCP client configuration or machine.

The threat model is in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).
