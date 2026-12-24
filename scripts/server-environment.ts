// SPDX-License-Identifier: Apache-2.0
// The settings that `server.json` (the MCP Registry entry) shows to clients, written there by `release.ts sync-version`.
// Import-free: the release script runs it under plain Node. Not every setting belongs here, only what a person needs to
// connect one store view and to turn the opt-in groups on; the rest is in docs/guide/configuration.md.
// A `default` is what the server uses when the setting is absent. Settings that are only valid together with others
// have none, because a client may send every default it sees.

interface ServerEnvironmentVariable {
  readonly name: string;
  readonly description: string;
  readonly isRequired: boolean;
  readonly isSecret?: true;
  readonly format: 'string' | 'number' | 'filepath';
  readonly default?: string;
  readonly choices?: readonly string[];
}

export const SERVER_ENVIRONMENT: readonly ServerEnvironmentVariable[] = [
  {
    name: 'LB_ENVIRONMENT_ID',
    description:
      'The Live Search data space (environment) id. Without it the server lists its tools, and every call says what to set.',
    isRequired: true,
    format: 'string',
  },
  {
    name: 'LB_API_KEY',
    description: 'The storefront API key (sent as X-Api-Key).',
    isRequired: true,
    isSecret: true,
    format: 'string',
  },
  {
    name: 'LB_ENVIRONMENT',
    description: 'production or sandbox. Must match the key.',
    isRequired: false,
    format: 'string',
    default: 'production',
    choices: ['production', 'sandbox'],
  },
  {
    name: 'LB_WEBSITE_CODE',
    description: 'Website code.',
    isRequired: false,
    format: 'string',
    default: 'base',
  },
  {
    name: 'LB_STORE_CODE',
    description: 'Store (group) code, not the store view code.',
    isRequired: false,
    format: 'string',
    default: 'main_website_store',
  },
  {
    name: 'LB_STORE_VIEW_CODE',
    description: 'Store view code.',
    isRequired: false,
    format: 'string',
    default: 'default',
  },
  {
    name: 'LB_CUSTOMER_GROUP',
    description: 'Customer group id. 0 is a guest (not logged in).',
    isRequired: false,
    format: 'string',
    default: '0',
  },
  {
    name: 'LB_STOREFRONT_URL',
    description: 'Base URL of the storefront (https). Adds links to products, searches and categories.',
    isRequired: false,
    format: 'string',
  },
  {
    name: 'LB_GROUPS',
    description:
      'Comma-separated tool groups. Add admin for synonyms, rules, facets and search analytics (needs the admin key pair), writes for changes a person approves.',
    isRequired: false,
    format: 'string',
    default: 'core,search,catalog,diagnostics',
  },
  {
    name: 'LB_ADMIN_API_KEY',
    description:
      'Optional, for the admin group: the Services Connector API key. Set it together with LB_ADMIN_PRIVATE_KEY_FILE. The key pair can write and reaches every data space of its project.',
    isRequired: false,
    isSecret: true,
    format: 'string',
  },
  {
    name: 'LB_ADMIN_PRIVATE_KEY_FILE',
    description: 'Optional: path of the Services Connector private key (PKCS#8 PEM).',
    isRequired: false,
    format: 'filepath',
  },
  {
    name: 'LB_ADMIN_GATEWAY',
    description:
      'Optional: the gateway of the admin key pair, production (when not set) or sandbox. Only with the key pair.',
    isRequired: false,
    format: 'string',
    choices: ['production', 'sandbox'],
  },
  {
    name: 'LB_WRITES',
    description:
      'on lets the assistant propose changes that a person approves. Also needs writes in LB_GROUPS, LB_ADMIN_WRITES=on and the admin key pair.',
    isRequired: false,
    format: 'string',
    default: 'off',
    choices: ['on', 'off'],
  },
  {
    name: 'LB_ADMIN_WRITES',
    description: 'on allows writes on this store view.',
    isRequired: false,
    format: 'string',
    default: 'off',
    choices: ['on', 'off'],
  },
];
