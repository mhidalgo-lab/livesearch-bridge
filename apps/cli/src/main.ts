// SPDX-License-Identifier: Apache-2.0
import {
  createLogger,
  DEPRECATED_CONFIG,
  type DeprecatedConfig,
  deprecationWarnings,
  outboundFetch,
  VERSION,
} from '@livesearch-bridge/core';
import { ConfigError, loadConfig, verifyAdminKeys } from './config.ts';
import { doctor } from './doctor.ts';
import { checkLocal, nodeEnv, nodeFs } from './doctor-clients.ts';
import { doctorRemote } from './doctor-remote.ts';
import { healthcheck } from './healthcheck.ts';
import { loadServeConfig } from './serve-config.ts';
import { CLIENTS, type Client, snippet } from './snippets.ts';
import { startStdio } from './stdio.ts';

export interface Io {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/** Every first argument the program takes; the switch below is checked against it. Public contract (ADR-0027). */
export const COMMAND_NAMES = [
  'stdio',
  'serve',
  'doctor',
  'config',
  'healthcheck',
  'admin',
  'rotate-keys',
  'version',
  '--version',
  '-v',
  'help',
  '--help',
  '-h',
] as const;
type CommandName = (typeof COMMAND_NAMES)[number];
const isCommand = (name: string): name is CommandName => (COMMAND_NAMES as readonly string[]).includes(name);

const USAGE = `livesearch-bridge ${VERSION} — unofficial MCP server for Adobe Live Search (not affiliated with Adobe)

Usage:
  livesearch-bridge [stdio]              Serve MCP over stdio (default)
  livesearch-bridge serve                Run the team server over HTTP (LB_MASTER_KEY, LB_DB_PATH, LB_SERVE_HOST, LB_SERVE_PORT; see docs/guide/configuration.md)
  livesearch-bridge doctor               Check client config files, the plugin version and the connection (read-only)
  livesearch-bridge doctor --remote <url>
                                         Check a team server workspace with the token in LB_REMOTE_TOKEN
  livesearch-bridge config snippet <client>
                                         Print a client configuration (${CLIENTS.join(', ')})
  livesearch-bridge healthcheck          Exit 0 if a local serve answers /healthz (the container HEALTHCHECK; reads LB_SERVE_PORT only)
  livesearch-bridge admin <resource> <verb>
                                         Manage the team server: users, tokens, credentials, scopes, workspaces, grants, audit (admin --help)
  livesearch-bridge rotate-keys          Re-seal stored keys under the first master key (local database)
  livesearch-bridge version              Print the version
  livesearch-bridge help                 This text

Configuration comes from LB_* environment variables or an LB_CONFIG YAML file;
see https://github.com/mhidalgo-lab/livesearch-bridge/blob/main/docs/guide/configuration.md`;

/** Exit code, or 'serving' while the stdio server runs. */
export async function main(
  argv: readonly string[],
  io: Io,
  deprecated: readonly DeprecatedConfig[] = DEPRECATED_CONFIG,
): Promise<number | 'serving'> {
  const [command = 'stdio', ...rest] = argv;
  if (!isCommand(command)) {
    io.err(`Unknown command "${command.slice(0, 40)}".\n\n${USAGE}`);
    return 2;
  }
  // The management commands read their settings where they use them; the others report theirs with the configuration.
  // `doctor --remote` never loads the configuration, so it is one of them.
  const managing =
    command === 'admin' ||
    command === 'rotate-keys' ||
    (command === 'doctor' && rest.some((a) => /^--remote(=|$)/.test(a)));
  for (const line of deprecationWarnings({ argv, ...(managing ? { env: io.env } : {}) }, deprecated))
    io.err(`Warning: ${line}`);
  try {
    switch (command) {
      case 'version':
      case '--version':
      case '-v':
        io.out(VERSION);
        return 0;
      case 'help':
      case '--help':
      case '-h':
        io.out(USAGE);
        return 0;
      case 'config': {
        const [sub, client] = rest;
        if (sub !== 'snippet' || !(CLIENTS as readonly string[]).includes(client ?? '')) {
          io.err(`Usage: livesearch-bridge config snippet <${CLIENTS.join('|')}>`);
          return 2;
        }
        io.out(snippet(client as Client));
        return 0;
      }
      case 'doctor': {
        if (rest.some((a) => a === '--remote' || a.startsWith('--remote=')))
          return await doctorRemote(rest, io);
        const local = checkLocal(nodeFs, nodeEnv(io.env), VERSION);
        for (const line of local.lines) io.out(line);
        io.out('');
        const config = loadConfig(io.env, undefined, { deprecated });
        for (const line of config.deprecations ?? []) io.out(`Deprecated: ${line}`);
        if (config.kind === 'setup') {
          io.err(
            `Not configured: missing ${config.missing.join(', ')} (or use LB_CONFIG). See docs/guide/configuration.md.`,
          );
          return 1;
        }
        await verifyAdminKeys(config);
        return await doctor(
          config,
          { fetch: outboundFetch, logger: createLogger({ level: 'error' }) },
          io.out,
        );
      }
      case 'serve': {
        const config = loadServeConfig(io.env, undefined, undefined, deprecated);
        // Imported when used, here and below: stdio must not load the database driver (ADR-0021).
        const { startServe } = await import('./serve.ts');
        await startServe(config);
        return 'serving';
      }
      case 'healthcheck':
        return await healthcheck(io);
      case 'admin':
        return await (await import('./admin/index.ts')).adminCommand(rest, io);
      case 'rotate-keys':
        return await (await import('./admin/index.ts')).rotateKeysCommand(rest, io);
      case 'stdio': {
        const config = loadConfig(io.env, undefined, { deprecated });
        await verifyAdminKeys(config);
        startStdio(config);
        return 'serving';
      }
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      io.err(`Configuration error: ${error.message}`);
      return 1;
    }
    throw error;
  }
}
