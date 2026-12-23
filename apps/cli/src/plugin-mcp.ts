// SPDX-License-Identifier: Apache-2.0
// The plugin's `.mcp.json` and the root Agent Plugins `mcp.json`. Import-free on purpose: the release script
// (`scripts/release.ts sync-version`) runs it under plain Node to rewrite the files when the version changes.
//
// The plugin prompts for the data space id and a sensitive API key (`userConfig` in its manifest) and the client
// substitutes them: nothing secret is ever written in the file. The package version is pinned to the plugin's own.
// The admin settings (ADR-0020) default to empty, which the server reads as "not set": the admin group stays off
// until the person sets `groups` and the key pair. The write settings (ADR-0021) are empty too: writes stay off.

export const PLUGIN_PATH = 'plugins/livesearch-bridge';

export function pluginMcpJson(version: string): string {
  // Written out by hand in the shape the formatter keeps, so a formatted file equals the generated one.
  return `{
  "mcpServers": {
    "livesearch": {
      "command": "npx",
      "args": ["-y", "livesearch-bridge@${version}"],
      "env": {
        "LB_ENVIRONMENT_ID": "\${user_config.environment_id}",
        "LB_API_KEY": "\${user_config.api_key}",
        "LB_ENVIRONMENT": "\${user_config.environment}",
        "LB_WEBSITE_CODE": "\${user_config.website_code}",
        "LB_STORE_CODE": "\${user_config.store_code}",
        "LB_STORE_VIEW_CODE": "\${user_config.store_view_code}",
        "LB_GROUPS": "\${user_config.groups}",
        "LB_ADMIN_API_KEY": "\${user_config.admin_api_key}",
        "LB_ADMIN_PRIVATE_KEY_FILE": "\${user_config.admin_private_key_file}",
        "LB_ADMIN_GATEWAY": "\${user_config.admin_gateway}",
        "LB_ADMIN_URL": "\${user_config.admin_url}",
        "LB_WRITES": "\${user_config.writes}",
        "LB_ADMIN_WRITES": "\${user_config.admin_writes}",
        "LB_WRITES_PER_HOUR": "\${user_config.writes_per_hour}",
        "LB_WRITES_DB": "\${user_config.writes_db}"
      }
    }
  }
}
`;
}

export const AGENT_PLUGINS_SPEC_VERSION = '1.0.0';

/**
 * The root `mcp.json` (Agent Plugins 1.0.0). The spec forbids secrets in `env`, so the entry carries none: the client
 * supplies LB_ENVIRONMENT_ID and LB_API_KEY (or LB_CONFIG) the way it manages credentials; until it has them the
 * server lists its tools and every call says what to set (ADR-0024). The settings are described under the manifest's `extensions` entry.
 */
export function agentPluginMcpJson(version: string): string {
  return `{
  "$schema": "https://agent-plugins.org/schemas/${AGENT_PLUGINS_SPEC_VERSION}/mcp.schema.json",
  "mcpServers": {
    "livesearch": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "livesearch-bridge@${version}"]
    }
  }
}
`;
}
