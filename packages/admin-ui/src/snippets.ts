// SPDX-License-Identifier: Apache-2.0
// Client configuration snippets for a workspace's MCP URL. Pure text, no markup: the screen puts each snippet in a
// `<pre><code>` through JSX, which escapes it. Formats were checked against each client's documentation (see
// docs/guide/clients.md); where a client cannot send a bearer header from its config file, the snippet says what to do.

export type SnippetClient = 'claude-code' | 'claude-desktop' | 'vscode' | 'cursor' | 'windsurf' | 'generic';

export interface Snippet {
  readonly client: SnippetClient;
  readonly label: string;
  /** Where the text goes, in words. */
  readonly where: string;
  readonly code: string;
  readonly notes: readonly string[];
}

/** What a snippet shows where the token goes when the real one is not shown. */
export const TOKEN_PLACEHOLDER = 'YOUR_DEVICE_TOKEN';

export interface SnippetInput {
  /** The workspace's MCP URL: `{LB_PUBLIC_URL}/mcp/{workspace}`. */
  readonly url: string;
  /** The workspace name, a lowercase slug: it names the server in the client. */
  readonly workspace: string;
  /** The device token, or undefined for the placeholder. */
  readonly token?: string | undefined;
  /** A pass-through workspace also needs the caller's own storefront key and environment id as headers. */
  readonly passThrough?: boolean;
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);

/** The name the server gets in a client: `livesearch-{workspace}`. */
export const serverName = (workspace: string): string => `livesearch-${workspace}`;

/** The headers every request carries: the bearer token, plus the pass-through key headers where they apply. */
export function snippetHeaders(input: SnippetInput): Array<[string, string]> {
  const headers: Array<[string, string]> = [['Authorization', `Bearer ${input.token ?? TOKEN_PLACEHOLDER}`]];
  if (input.passThrough === true) {
    headers.push(['LB-Api-Key', 'YOUR_STOREFRONT_API_KEY'], ['LB-Environment-Id', 'YOUR_ENVIRONMENT_ID']);
  }
  return headers;
}

const PASS_THROUGH_NOTE =
  'This workspace takes your own storefront key with every request: replace YOUR_STOREFRONT_API_KEY and YOUR_ENVIRONMENT_ID with yours (optional headers LB-Environment, LB-Api, LB-Website-Code, LB-Store-Code, LB-Store-View-Code and LB-Customer-Group are described in the guide).';

export function snippetsFor(input: SnippetInput): readonly Snippet[] {
  const name = serverName(input.workspace);
  const headers = snippetHeaders(input);
  const headerObject = Object.fromEntries(headers);
  const extra = input.passThrough === true ? [PASS_THROUGH_NOTE] : [];

  const claudeCode = [
    'claude mcp add --transport http',
    name,
    input.url,
    ...headers.map(([k, v]) => `--header "${k}: ${v}"`),
  ].join(' \\\n  ');

  // Claude Desktop's config file starts local programs; it has no field for a remote URL and headers. The documented
  // route for a remote server with a static header is the `mcp-remote` proxy, which needs Node.js. Each header value
  // goes through an environment variable, with no space after the colon (a known quoting problem of `npx` on Windows).
  const desktopEnv: Record<string, string> = {};
  const desktopArgs = ['mcp-remote', input.url];
  headers.forEach(([k, v], i) => {
    const variable = `LB_HEADER_${i + 1}`;
    desktopEnv[variable] = v;
    desktopArgs.push('--header', `${k}:\${${variable}}`);
  });

  return [
    {
      client: 'claude-code',
      label: 'Claude Code',
      where:
        'Run in a terminal. Add `--scope user` to use it in every project, or `--scope project` to share the entry through .mcp.json (do not commit a real token).',
      code: claudeCode,
      notes: extra,
    },
    {
      client: 'claude-desktop',
      label: 'Claude Desktop',
      where:
        'claude_desktop_config.json (Settings, Developer, Edit Config). Restart Claude Desktop afterwards.',
      code: json({ mcpServers: { [name]: { command: 'npx', args: desktopArgs, env: desktopEnv } } }),
      notes: [
        'The config file of Claude Desktop starts local programs; it does not take a remote URL with headers. This entry runs the mcp-remote proxy (it needs Node.js) so the token is sent as a header.',
        'Connectors added in Claude Desktop under Settings, Connectors use OAuth, which this server does not offer for device tokens, so they cannot carry the token.',
        ...extra,
      ],
    },
    {
      client: 'vscode',
      label: 'VS Code',
      where: '.vscode/mcp.json in the workspace, or "MCP: Open User Configuration" for every workspace.',
      code: json({
        inputs: [
          {
            type: 'promptString',
            id: 'livesearch-token',
            description: 'LiveSearch Bridge device token',
            password: true,
          },
        ],
        servers: {
          [name]: {
            type: 'http',
            url: input.url,
            headers: {
              ...headerObject,
              // biome-ignore lint/suspicious/noTemplateCurlyInString: a VS Code input reference, not a template
              Authorization: 'Bearer ${input:livesearch-token}',
            },
          },
        },
      }),
      notes: [
        'VS Code asks for the token the first time the server starts and keeps it out of the file, so the file is safe to commit. Paste the device token when it asks.',
        ...extra,
      ],
    },
    {
      client: 'cursor',
      label: 'Cursor',
      where: '.cursor/mcp.json in the project, or ~/.cursor/mcp.json for every project.',
      code: json({ mcpServers: { [name]: { url: input.url, headers: headerObject } } }),
      notes: ['The file holds the token: keep it out of version control.', ...extra],
    },
    {
      client: 'windsurf',
      label: 'Windsurf',
      where:
        "Windsurf: Cascade, MCP servers, View raw config. Check the client's documentation for the file location.",
      code: json({ mcpServers: { [name]: { serverUrl: input.url, headers: headerObject } } }),
      notes: [
        'Windsurf names the URL field serverUrl in this file. Its documentation moves, so check the current field names there if the server does not connect.',
        'The file holds the token: keep it out of version control.',
        ...extra,
      ],
    },
    {
      client: 'generic',
      label: 'Other clients',
      where: 'Any client that connects to a remote MCP server over Streamable HTTP.',
      code: json({ url: input.url, headers: headerObject }),
      notes: [
        'Send POST requests with these headers to the URL. Field names differ between clients.',
        ...extra,
      ],
    },
  ];
}
