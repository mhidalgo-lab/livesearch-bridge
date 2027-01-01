# Tasks

One file per deliverable, with YAML front matter (`id`, `title`, `status: todo|doing|done|blocked`, `depends`,
`adr`). See ADR-0001.

| Task | Status |
|---|---|
| [P0-01: Foundation docs and ADRs](phase-0/P0-01-foundation-docs.md) | done |
| [P0-02: Spike: storefront API behaviour](phase-0/P0-02-spike-storefront.md) | done |
| [P0-03: Schema snapshot and document contract test](phase-0/P0-03-schema-snapshot.md) | done |
| [P0-04: Spike: admin API (for phase 4)](phase-0/P0-04-spike-admin.md) | done |
| [P1-01: Core: client, documents, output contract](phase-1/P1-01-core.md) | done |
| [P1-02: v1 tools, prompts and resource](phase-1/P1-02-tools.md) | done |
| [P1-03: CLI: stdio, doctor, snippets, config](phase-1/P1-03-cli.md) | done |
| [P1-04: Claude Code plugin and Agent Plugins manifests](phase-1/P1-04-plugin.md) | done |
| [P1-05: CI, security and release pipeline](phase-1/P1-05-ci-release.md) | done |
| [P1-06: First release 0.1.0](phase-1/P1-06-first-release.md) | done |
| [P1-07: Spike follow-ups (storefront)](phase-1/P1-07-spike-follow-ups.md) | blocked |
| [P2-01: Tool: list_categories](phase-2/P2-01-tool-list-categories.md) | done |
| [P2-02: Category names wherever a category path is taken](phase-2/P2-02-category-names-wherever-a-category-path-is-taken.md) | done |
| [P2-03: Tool: get_search_suggestions](phase-2/P2-03-tool-get-search-suggestions.md) | doing |
| [P2-04: Resolve a configurable selection in get_product_variants](phase-2/P2-04-resolve-a-configurable-selection-in-get-product.md) | done |
| [P2-05: Tool: check_search_queries](phase-2/P2-05-tool-check-search-queries.md) | done |
| [P2-06: Tool: scan_listing_quality](phase-2/P2-06-tool-scan-listing-quality.md) | done |
| [P2-07: Tool: diagnose_facet](phase-2/P2-07-tool-diagnose-facet.md) | done |
| [P2-08: Compare customer groups](phase-2/P2-08-compare-customer-groups.md) | done |
| [P2-09: Storefront deep links](phase-2/P2-09-storefront-deep-links.md) | done |
| [P2-10: Spike: Commerce Optimizer catalog views](phase-2/P2-10-spike-commerce-optimizer-catalog-views.md) | done |
| [P2-11: Commerce Optimizer scopes](phase-2/P2-11-commerce-optimizer-scopes.md) | done |
| [P2-12: Spike: product recommendations](phase-2/P2-12-spike-product-recommendations.md) | done |
| [P2-13: Prompts and argument completion](phase-2/P2-13-prompts-and-argument-completion.md) | done |
| [P2-14: Resources: scopes, attributes and categories](phase-2/P2-14-resources-scopes-attributes-and-categories.md) | done |
| [P2-15: Response cache](phase-2/P2-15-response-cache.md) | done |
| [P2-16: Plugin and CLI polish](phase-2/P2-16-plugin-and-cli-polish.md) | done |
| [P2-17: Evals and descriptions for the new tools](phase-2/P2-17-evals-and-descriptions-for-the-new-tools.md) | doing |
| [P2-18: Phase 2 review and release 0.2.0](phase-2/P2-18-phase-2-review-and-release-0-2-0.md) | done |
| [P3-01: Storage interface, schema and migrations](phase-3/P3-01-storage-interface-schema-and-migrations.md) | done |
| [P3-02: SQLite adapter for Node](phase-3/P3-02-sqlite-adapter-for-node.md) | done |
| [P3-03: Secrets encryption and master-key rotation](phase-3/P3-03-secrets-encryption-and-master-key-rotation.md) | done |
| [P3-04: Access model: workspaces and grants](phase-3/P3-04-access-model-workspaces-and-grants.md) | done |
| [P3-05: Device access tokens](phase-3/P3-05-device-access-tokens.md) | done |
| [P3-06: HTTP app with per-workspace MCP endpoints](phase-3/P3-06-http-app-with-per-workspace-mcp-endpoints.md) | done |
| [P3-07: Rate limits and per-tenant budgets](phase-3/P3-07-rate-limits-and-per-tenant-budgets.md) | done |
| [P3-08: Audit log](phase-3/P3-08-audit-log.md) | done |
| [P3-09: Admin REST API](phase-3/P3-09-admin-rest-api.md) | done |
| [P3-10: CLI management commands](phase-3/P3-10-cli-management-commands.md) | done |
| [P3-11: Credential validation](phase-3/P3-11-credential-validation.md) | done |
| [P3-12: Pass-through workspaces](phase-3/P3-12-pass-through-workspaces.md) | done |
| [P3-13: Docker image](phase-3/P3-13-docker-image.md) | done |
| [P3-14: Authorization and isolation tests](phase-3/P3-14-authorization-and-isolation-tests.md) | done |
| [P3-15: Security inventories and threat model](phase-3/P3-15-security-inventories-and-threat-model.md) | done |
| [P3-16: Self-hosting docs, review and release 0.3.0](phase-3/P3-16-self-hosting-docs-review-and-release-0-3-0.md) | done |
| [P4-01: Worker entry, bindings and single-flight boot](phase-4/P4-01-worker-entry-bindings-and-single-flight-boot.md) | done |
| [P4-02: D1 adapter and shared migration runner](phase-4/P4-02-d1-adapter-and-shared-migration-runner.md) | done |
| [P4-03: Workers plan presets and per-call budgets](phase-4/P4-03-workers-plan-presets-and-per-call-budgets.md) | done |
| [P4-04: Rate limiting on Workers](phase-4/P4-04-rate-limiting-on-workers.md) | done |
| [P4-05: Cloudflare setup script](phase-4/P4-05-cloudflare-setup-script.md) | done |
| [P4-06: Worker test suite](phase-4/P4-06-worker-test-suite.md) | done |
| [P4-07: Scheduled jobs](phase-4/P4-07-scheduled-jobs.md) | done |
| [P4-08: Self-hosted to Worker migration](phase-4/P4-08-self-hosted-to-worker-migration.md) | done |
| [P4-09: CPU benchmark and cold start](phase-4/P4-09-cpu-benchmark-and-cold-start.md) | done |
| [P4-10: Cloudflare docs, review and release 0.4.0](phase-4/P4-10-cloudflare-docs-review-and-release-0-4-0.md) | done |
| [P5-01: Identity providers and owner bootstrap](phase-5/P5-01-identity-providers-and-owner-bootstrap.md) | done |
| [P5-02: Admin sessions, roles, CSRF and re-authentication](phase-5/P5-02-admin-sessions-roles-csrf-and-re-authentication.md) | done |
| [P5-03: Admin UI scaffold](phase-5/P5-03-admin-ui-scaffold.md) | done |
| [P5-04: Admin screens](phase-5/P5-04-admin-screens.md) | done |
| [P5-05: Audit viewer and usage statistics](phase-5/P5-05-audit-viewer-and-usage-statistics.md) | done |
| [P5-06: Connect page](phase-5/P5-06-connect-page.md) | done |
| [P5-07: Member self-service](phase-5/P5-07-member-self-service.md) | done |
| [P5-08: Browser E2E and DAST baseline](phase-5/P5-08-browser-e2e-and-dast-baseline.md) | done |
| [P5-09: Admin security review, docs and release 0.5.0](phase-5/P5-09-admin-security-review-docs-and-release-0-5-0.md) | done |
| [P6-01: OAuth 2.1 authorization server](phase-6/P6-01-oauth-2-1-authorization-server.md) | done |
| [P6-02: Protected resource metadata per workspace](phase-6/P6-02-protected-resource-metadata-per-workspace.md) | done |
| [P6-03: Client registration: CIMD and DCR](phase-6/P6-03-client-registration-cimd-and-dcr.md) | done |
| [P6-04: Consent and device handling](phase-6/P6-04-consent-and-device-handling.md) | done |
| [P6-05: Token lifecycle](phase-6/P6-05-token-lifecycle.md) | done |
| [P6-06: Abuse controls for unauthenticated endpoints](phase-6/P6-06-abuse-controls-for-unauthenticated-endpoints.md) | done |
| [P6-07: Admin: connected apps and devices](phase-6/P6-07-admin-connected-apps-and-devices.md) | done |
| [P6-08: Client compatibility matrix](phase-6/P6-08-client-compatibility-matrix.md) | doing |
| [P6-09: OAuth docs, review and release 0.6.0](phase-6/P6-09-oauth-docs-review-and-release-0-6-0.md) | done |
| [P7-01: ADR: admin read tier](phase-7/P7-01-adr-admin-read-tier.md) | done |
| [P7-02: Admin client and fake](phase-7/P7-02-admin-client-and-fake.md) | done |
| [P7-03: Tool: list_synonyms](phase-7/P7-03-tool-list-synonyms.md) | done |
| [P7-04: Tools: list_merchandising_rules and get_merchandising_rule](phase-7/P7-04-tools-list-merchandising-rules-and-get-merchandi.md) | done |
| [P7-05: Tool: explain_query_rules](phase-7/P7-05-tool-explain-query-rules.md) | done |
| [P7-06: Tool: get_facet_config](phase-7/P7-06-tool-get-facet-config.md) | done |
| [P7-07: Tool: get_search_performance](phase-7/P7-07-tool-get-search-performance.md) | done |
| [P7-08: Catalog sync status](phase-7/P7-08-catalog-sync-status.md) | done |
| [P7-09: Admin deep links](phase-7/P7-09-admin-deep-links.md) | done |
| [P7-10: Admin data in the diagnostic tools](phase-7/P7-10-admin-data-in-the-diagnostic-tools.md) | done |
| [P7-11: Admin group: prompts, eval cases, guide and release 0.7.0](phase-7/P7-11-admin-group-prompts-eval-cases-guide-and-release.md) | done |
| [P8-01: ADR: write pipeline](phase-8/P8-01-adr-write-pipeline.md) | done |
| [P8-02: Write framework](phase-8/P8-02-write-framework.md) | done |
| [P8-03: Approval through elicitation and an approval page](phase-8/P8-03-approval-through-elicitation-and-an-approval-pag.md) | done |
| [P8-04: Deployment-wide write limiter](phase-8/P8-04-deployment-wide-write-limiter.md) | done |
| [P8-05: Snapshots and undo](phase-8/P8-05-snapshots-and-undo.md) | done |
| [P8-06: Writes wave 1: synonyms](phase-8/P8-06-writes-wave-1-synonyms.md) | done |
| [P8-07: Writes wave 2: merchandising rules](phase-8/P8-07-writes-wave-2-merchandising-rules.md) | done |
| [P8-08: Sandbox write verification](phase-8/P8-08-sandbox-write-verification.md) | done |
| [P8-09: Writes: threat model, docs and release 0.8.0](phase-8/P8-09-writes-threat-model-docs-and-release-0-8-0.md) | done |
| [P9-01: MCP Tasks for long tools](phase-9/P9-01-mcp-tasks-for-long-tools.md) | done |
| [P9-02: MCP Apps: charts](phase-9/P9-02-mcp-apps-charts.md) | done |
| [P9-03: Search quality monitors](phase-9/P9-03-search-quality-monitors.md) | done |
| [P9-04: Self-monitoring with OpenTelemetry](phase-9/P9-04-self-monitoring-with-opentelemetry.md) | done |
| [P9-05: OS keychain for local credentials](phase-9/P9-05-os-keychain-for-local-credentials.md) | done |
| [P9-06: Config import and export](phase-9/P9-06-config-import-and-export.md) | done |
| [P9-07: Per-grant quotas and usage dashboard](phase-9/P9-07-per-grant-quotas-and-usage-dashboard.md) | done |
| [P9-08: Tool discovery without credentials](phase-9/P9-08-tool-discovery-without-credentials.md) | done |
| [P9-09: Upstream schema drift watch](phase-9/P9-09-upstream-schema-drift-watch.md) | done |
| [P9-10: doctor for remote servers](phase-9/P9-10-doctor-for-remote-servers.md) | done |
| [P10-01: Threat model final review and fuzzing](phase-10/P10-01-threat-model-final-review-and-fuzzing.md) | done |
| [P10-02: Independent security review](phase-10/P10-02-independent-security-review.md) | todo |
| [P10-03: Performance and cost benchmarks](phase-10/P10-03-performance-and-cost-benchmarks.md) | done |
| [P10-04: Documentation site](phase-10/P10-04-documentation-site.md) | done |
| [P10-05: Versioning, support and deprecation policy](phase-10/P10-05-versioning-support-and-deprecation-policy.md) | done |
| [P10-06: Supply-chain hardening](phase-10/P10-06-supply-chain-hardening.md) | doing |
| [P10-07: MCP Registry publishing and directory listings](phase-10/P10-07-mcp-registry-publishing-and-directory-listings.md) | done |
| [P10-08: 1.0 launch](phase-10/P10-08-1-0-launch.md) | todo |
| [P10-09: Version PR for shipped dependency updates](phase-10/P10-09-dependency-changesets.md) | done |
| [P10-10: Resource reads in the audit log and usage](phase-10/P10-10-audit-resource-reads.md) | done |
| [P10-11: Review follow-ups: incomplete answers, cost and retries, monitor delivery](phase-10/P10-11-review-follow-ups.md) | done |
