# OpenSSF Best Practices: answers

Answers for the *passing* level of the [OpenSSF Best Practices badge](https://www.bestpractices.dev/en/criteria/0), with
the evidence for each. The project is registered as [project 18680](https://www.bestpractices.dev/projects/18680) and reached
the passing level on 2026-12-24. The answers on that site are the ones that count; only the owner can change them. When a
change here makes one untrue, correct it there too.

Four answers are the owner's own statement and are marked **owner**: nothing in the repository can prove them.

## Basics

| Criterion | Answer | Evidence |
|---|---|---|
| `description_good`, `interact` | Met | [README](../../README.md), [CONTRIBUTING](../../CONTRIBUTING.md) |
| `contribution`, `contribution_requirements` | Met | [CONTRIBUTING](../../CONTRIBUTING.md): pull requests, tests, sign-off; hard rules in [AGENTS.md](../../AGENTS.md) |
| `floss_license`, `floss_license_osi`, `license_location` | Met | Apache-2.0, [LICENSE](../../LICENSE) |
| `documentation_basics` | Met | [Quick start](../guide/quickstart-local.md), [self-hosting](../guide/self-hosting.md) and the other guides |
| `documentation_interface` | Met | [Tool reference](../reference/tools.md) (generated), [configuration](../guide/configuration.md), [admin API](../reference/admin-api.openapi.json) |
| `sites_https` | Met | GitHub, npm and GHCR, all HTTPS |
| `discussion`, `english` | Met | [GitHub issues](https://github.com/mhidalgo-lab/livesearch-bridge/issues) and pull requests, in English |
| `maintained` | Met | [Releases](https://github.com/mhidalgo-lab/livesearch-bridge/releases): ten in December 2026 |

## Change control

| Criterion | Answer | Evidence |
|---|---|---|
| `repo_public`, `repo_track`, `repo_interim`, `repo_distributed` | Met | Public git repository; work lands on `main` between releases |
| `version_unique`, `version_semver`, `version_tags` | Met | Semantic versions, one `v<version>` tag per release |
| `release_notes` | Met | [CHANGELOG](../../apps/cli/CHANGELOG.md), repeated on every GitHub Release. The site's scanner looks only in the root folder and proposes Unmet: keep Met |
| `release_notes_vulns` | N/A | No CVE has been assigned to this project |

## Reporting

| Criterion | Answer | Evidence |
|---|---|---|
| `report_process`, `report_tracker`, `report_archive` | Met | [GitHub issues](https://github.com/mhidalgo-lab/livesearch-bridge/issues) |
| `report_responses`, `enhancement_responses` | Met (**owner**) | No outside report has arrived yet; the owner commits to answering |
| `vulnerability_report_process`, `vulnerability_report_private` | Met | [SECURITY.md](../../SECURITY.md); private vulnerability reporting is on |
| `vulnerability_report_response` | N/A (**owner**) | Choose N/A if no private report arrived in the last six months. SECURITY.md promises 7 days |

## Quality

| Criterion | Answer | Evidence |
|---|---|---|
| `build`, `build_common_tools`, `build_floss_tools` | Met | `pnpm install && pnpm build` ([CONTRIBUTING](../../CONTRIBUTING.md)) |
| `test`, `test_invocation` | Met | `pnpm test`; [testing](../dev/testing.md) |
| `test_most` | Met, without a number | Unit, protocol, isolation, Worker and browser suites. Coverage is not measured, so do not claim a percentage |
| `test_continuous_integration` | Met | [ci.yml](../../.github/workflows/ci.yml) on every pull request and push |
| `test_policy`, `tests_documented_added` | Met | [AGENTS.md](../../AGENTS.md) "Conventions", [CONTRIBUTING](../../CONTRIBUTING.md) |
| `tests_are_added` | Met | For example [pull request 47](https://github.com/mhidalgo-lab/livesearch-bridge/pull/47) (phase 9) |
| `warnings`, `warnings_fixed`, `warnings_strict` | Met | TypeScript in strict mode, Biome and the repository checks in `pnpm lint`; errors fail CI, Biome warnings (37 in 568 files on 2026-12-24) do not |

## Security

| Criterion | Answer | Evidence |
|---|---|---|
| `know_secure_design`, `know_common_errors` | Met (**owner**) | A statement about a person. The [threat model](../THREAT_MODEL.md) supports it |
| `crypto_published`, `crypto_call`, `crypto_floss`, `crypto_working` | Met | WebCrypto and `jose` only; AES-256-GCM, SHA-256, HMAC-SHA-256: [cryptography](cryptography.md) |
| `crypto_keylength` | Met | 256-bit symmetric keys and tokens; an RSA admin key below 2048 bits is refused ([cryptography](cryptography.md), C25) |
| `crypto_weaknesses` | Met | SHA-1 appears once, for a header value that Live Search defines that way; it protects nothing (C10) |
| `crypto_pfs` | N/A | The software agrees no session keys; TLS belongs to the platform and the reverse proxy |
| `crypto_password_storage` | N/A | It stores no passwords. Tokens are 256 random bits, kept as SHA-256 |
| `crypto_random` | Met | `crypto.getRandomValues` ([random sources](cryptography.md#random-sources)) |
| `delivery_mitm`, `delivery_unsigned` | Met | HTTPS only; provenance on npm, GitHub Releases and the image, which is also signed ([how to verify](../guide/verify-release.md)) |
| `vulnerabilities_fixed_60_days`, `vulnerabilities_critical_fixed` | Met | `pnpm audit` and an image scan on every pull request and weekly; both were clean on 2026-12-24. Check again on the day you submit |
| `no_leaked_credentials` | Met | gitleaks over the full history on every pull request; GitHub secret scanning had no open alert |

## Analysis

| Criterion | Answer | Evidence |
|---|---|---|
| `static_analysis`, `static_analysis_common_vulnerabilities`, `static_analysis_often` | Met | CodeQL with `security-extended` on every pull request, push and week ([security.yml](../../.github/workflows/security.yml)) |
| `static_analysis_fixed` | Met | No open CodeQL alert; the open code scanning alerts are Scorecard's. Two `js/file-access-to-http` alerts were dismissed as "won't fix": say so if asked |
| `dynamic_analysis` | Met | OWASP ZAP baseline ([e2e.yml](../../.github/workflows/e2e.yml)) and property-based tests with fast-check |
| `dynamic_analysis_unsafe` | N/A | TypeScript only, no memory-unsafe code |
| `dynamic_analysis_enable_assertions` | Met | The property-based tests assert invariants on generated input |
| `dynamic_analysis_fixed` | Met | A new Medium or High ZAP alert fails the run; accepted ones carry a reason in `.zap/rules.tsv` |

## Scorecard on 2026-12-24

[Scorecard](https://github.com/ossf/scorecard) 5.7.0, run by hand against the public repository, gave **6.4 of 10**. The
[scorecard workflow](../../.github/workflows/scorecard.yml) repeats it weekly and on every push to `main`, reports to
code scanning and publishes the result at [scorecard.dev](https://scorecard.dev/viewer/?uri=github.com/mhidalgo-lab/livesearch-bridge).

| Check | Score | Why, and what changes it |
|---|---|---|
| Binary-Artifacts, CI-Tests, Dangerous-Workflow, Dependency-Update-Tool, Fuzzing, License, Pinned-Dependencies, SAST, Token-Permissions | 10 | |
| Security-Policy | 4 | SECURITY.md had no link to the reporting form; it does now |
| Signed-Releases | 2 | Only 0.9.0 has its provenance attached to the GitHub Release. It rises with each release and reaches the older ones never |
| Branch-Protection | 0 | `main` had no rules on that day; the [ruleset](../dev/releasing.md#branch-rules-for-main) raises it. Full marks need a second reviewer |
| Code-Review | 0 | One maintainer: nobody else can approve |
| CII-Best-Practices | 0 | The badge was granted after this run |
| Maintained | 0 | The repository is younger than 90 days, until 2027-03-01 |
| Contributors | 3 | Contributors from one organisation |
| Packaging | not rated | Scorecard does not recognise a release through a reusable workflow |
