# livesearch-bridge

## 0.1.0

### Minor Changes

- cb57f62: First release: a read-only MCP server for Adobe Live Search and Catalog Service over stdio. Tools to check the
  connection and configuration, search products, list facets and searchable attributes, read a product and its
  variants, diagnose why a product does not show, and compare results across scopes and customer groups. Configured
  through `LB_*` environment variables or a YAML file of named scopes; `livesearch-bridge doctor` checks the setup.
