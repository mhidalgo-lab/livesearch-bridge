// SPDX-License-Identifier: Apache-2.0
// Client configuration snippets (`livesearch-bridge config snippet <client>`). Placeholders only: a snippet never
// contains a real key. Every copy of a client entry in the docs is generated from here.

export const CLIENTS = ['claude-code', 'claude-desktop', 'cursor', 'vscode'] as const;
export type Client = (typeof CLIENTS)[number];

/**
 * The installed program, not npx: a client starts it in the open project, and npx runs what that folder brings along
 * (`node_modules/.bin`, also for its own shell), with the keys of the entry.
 */
const PROGRAM = { command: 'livesearch-bridge', args: [] as string[] };

const ENV = {
  LB_ENVIRONMENT_ID: '<your-environment-id>',
  LB_API_KEY: '<your-api-key>',
  LB_STORE_CODE: 'main_website_store',
  LB_STORE_VIEW_CODE: 'default',
};

export function snippet(client: Client): string {
  switch (client) {
    case 'claude-code':
      return [
        'claude mcp add livesearch \\',
        ...Object.entries(ENV).map(([k, v]) => `  -e ${k}='${v}' \\`),
        '  -- livesearch-bridge',
      ].join('\n');
    case 'claude-desktop':
    case 'cursor':
      return JSON.stringify({ mcpServers: { livesearch: { ...PROGRAM, env: ENV } } }, null, 2);
    case 'vscode':
      return JSON.stringify(
        {
          inputs: [
            { type: 'promptString', id: 'lb-api-key', description: 'Live Search API key', password: true },
          ],
          servers: {
            livesearch: {
              type: 'stdio',
              ...PROGRAM,
              // biome-ignore lint/suspicious/noTemplateCurlyInString: VS Code input variable, not a template.
              env: { ...ENV, LB_API_KEY: '${input:lb-api-key}' },
            },
          },
        },
        null,
        2,
      );
  }
}
