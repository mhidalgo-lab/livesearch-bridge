// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge admin ...` and `livesearch-bridge rotate-keys` (P3-10, P3-03).
import { readFileSync } from 'node:fs';
import { generateToken, rotate } from '@livesearch-bridge/auth';
import {
  CORE_TOOLS,
  createLogger,
  DEFAULT_GROUPS,
  DEFAULT_LIMITS,
  type FetchLike,
  uuidV4,
  VERSION,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import { parseOwnerInput } from '@livesearch-bridge/http-app';
import {
  type DeviceTokenRow,
  type GrantRow,
  type NewAuditRow,
  StorageConflictError,
  type TokenScope,
  type UserRow,
  type WorkspaceRow,
} from '@livesearch-bridge/storage';
import type { Io } from '../main.ts';
import { checkFlags, intFlag, parseAll, str, UsageError } from './args.ts';
import { ApiError, localClient, remoteClient } from './client.ts';
import { type Command, type Ctx, commandUsage, lookup } from './commands.ts';
import { LocalError, localApp, localOperator, openLocal } from './local.ts';
import { plain, printer } from './output.ts';
import { nodeSecretSource, type SecretSource } from './secret-input.ts';

export interface AdminOptions {
  /** Used for credential checks on the local target (tests pass a loopback fetch). */
  readonly fetch?: FetchLike;
  /** Used for the remote target. */
  readonly remoteFetch?: typeof fetch;
  readonly secrets?: SecretSource;
  readonly readFile?: (path: string) => string;
}

const USAGE = `livesearch-bridge ${VERSION} admin: manage the team server

Usage:
  livesearch-bridge admin init [--name <your name>] [--email <e>] [--workspace <name>]   (local database only)
${commandUsage()}
  livesearch-bridge rotate-keys [--batch-size N]   (local database only)

Global flags:
  --json            Print the API's JSON (for scripts)
  --as <id|email>   Local target: the owner or admin who acts (default: the only owner)
  --server <url>    Remote target: a team server, with an ADMIN-scope device token in LB_ADMIN_TOKEN
                    ('admin init' prints one; a token of scope mcp is refused by the admin API)

Target: by default the database in LB_DB_PATH, opened with the master key from LB_MASTER_KEY_FILE (or LB_MASTER_KEY).
Secrets are never taken from arguments: a storefront key comes from a hidden prompt or from stdin with --key-stdin.`;

function fail(io: Io, json: boolean, code: string, message: string): void {
  io.err(json ? JSON.stringify({ error: { code, message: plain(message) } }) : `${code}: ${plain(message)}`);
}

export async function adminCommand(
  argv: readonly string[],
  io: Io,
  options: AdminOptions = {},
): Promise<number> {
  const json = argv.includes('--json');
  try {
    if (argv.length === 0 || argv[0] === 'help' || argv.includes('--help')) {
      io.out(USAGE);
      return argv.length === 0 ? 2 : 0;
    }
    const parsed = parseAll(argv);
    const out = printer(io, parsed.flags['json'] === true);
    const secrets = options.secrets ?? nodeSecretSource;
    const readFile = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
    const warn = (text: string): void => io.err(text);

    // init
    if (parsed.positionals[0] === 'init' && parsed.positionals.length === 1) {
      checkFlags(parsed, ['name', 'email', 'workspace']);
      if (str(parsed, 'server') !== undefined)
        throw new UsageError('admin init works on the local database only.');
      return await init(parsed, io, out, warn);
    }

    const found = lookup(parsed.positionals);
    if (found === undefined)
      throw new UsageError(`Unknown admin command. Run: livesearch-bridge admin --help`);
    const { command, rest } = found;
    checkFlags(parsed, command.flags);
    const args = { ...parsed, positionals: rest };
    return (await run(command, args, io, out, secrets, readFile, options, warn)) ?? 0;
  } catch (error) {
    return report(error, io, json);
  }
}

async function run(
  command: Command,
  args: ReturnType<typeof parseAll>,
  io: Io,
  out: ReturnType<typeof printer>,
  secrets: SecretSource,
  readFile: (p: string) => string,
  options: AdminOptions,
  warn: (t: string) => void,
): Promise<number | undefined> {
  const server = str(args, 'server');
  if (server !== undefined) {
    if (str(args, 'as') !== undefined)
      throw new UsageError(
        '--as applies to the local target only; a remote call acts as the owner of the admin token.',
      );
    const token = io.env['LB_ADMIN_TOKEN'];
    if (token === undefined || token === '') {
      throw new UsageError(
        'Set LB_ADMIN_TOKEN to a device token of scope admin for --server (`admin init` prints one; or `admin tokens create me --name cli --scope admin`). A token is never taken from an argument.',
      );
    }
    const ctx: Ctx = {
      client: remoteClient(server, token, options.remoteFetch),
      out,
      io,
      secrets,
      readFile,
      local: undefined,
      operator: undefined,
    };
    return command.run(args, ctx);
  }
  const local = await openLocal(io.env, warn);
  try {
    const operator = await localOperator(local.storage, str(args, 'as'));
    const app = localApp({
      local,
      operator,
      tools: CORE_TOOLS,
      logger: createLogger({ level: 'error' }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    return await command.run(args, { client: localClient(app), out, io, secrets, readFile, local, operator });
  } finally {
    await local.close();
  }
}

function report(error: unknown, io: Io, json: boolean): number {
  if (error instanceof UsageError) {
    io.err(`${plain(error.message)}`);
    return 2;
  }
  if (error instanceof ApiError) {
    fail(io, json, error.code, error.message);
    return 1;
  }
  if (error instanceof LocalError) {
    fail(io, json, 'LB_CONFIG_MISSING', error.message);
    return 1;
  }
  fail(io, json, 'LB_INTERNAL', 'The command failed unexpectedly.');
  return 1;
}

/**
 * First run on a new database: migrate, the first owner, a workspace, the owner's grant and TWO device tokens, in one
 * atomic batch: an admin token (for this CLI against a server, and the admin API) and an mcp token (for an agent
 * configuration). Both are printed once.
 */
async function init(
  args: ReturnType<typeof parseAll>,
  io: Io,
  out: ReturnType<typeof printer>,
  warn: (t: string) => void,
): Promise<number> {
  const input = parseOwnerInput({
    name: str(args, 'name'),
    email: str(args, 'email'),
    workspace: str(args, 'workspace'),
  });
  if (!input.ok) throw new UsageError(input.message);
  const local = await openLocal(io.env, warn);
  try {
    const { storage } = local;
    const alreadyInitialised = new UsageError(
      'This database already has users, so init does nothing. Use the other admin commands.',
    );
    if ((await storage.listUsers()).length > 0) throw alreadyInitialised;
    const now = Date.now();
    const id = (): string => uuidV4(webCryptoRandom);
    const requestId = id();
    const owner: UserRow = {
      id: id(),
      email: input.value.email,
      name: input.value.name,
      role: 'owner',
      disabledAt: null,
      createdAt: now,
    };
    const workspace: WorkspaceRow = {
      id: id(),
      name: input.value.workspace,
      mode: 'stored',
      groups: [...DEFAULT_GROUPS],
      tools: null,
      callBudget: DEFAULT_LIMITS.callBudget,
      dailyQuota: null,
      defaultScope: null,
      disabledAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const grant: GrantRow = {
      id: id(),
      workspaceId: workspace.id,
      userId: owner.id,
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
      createdAt: now,
    };
    const makeToken = async (name: string, scope: TokenScope) => {
      const generated = await generateToken((n) => webCryptoRandom.bytes(n));
      const row: DeviceTokenRow = {
        id: id(),
        userId: owner.id,
        name,
        scope,
        prefix: generated.prefix,
        hash: generated.hash,
        createdAt: now,
        expiresAt: now + 90 * 86_400_000,
        lastUsedAt: null,
        revokedAt: null,
      };
      return { row, token: generated.token };
    };
    const adminToken = await makeToken('init admin', 'admin');
    const mcpToken = await makeToken('init mcp', 'mcp');
    const audited = (name: string, target: string, extra: Partial<NewAuditRow> = {}): NewAuditRow => ({
      at: now,
      requestId,
      userId: owner.id,
      tokenId: null,
      workspaceId: null,
      scopes: [],
      action: 'admin',
      name,
      target,
      argNames: [],
      upstreamRequests: 0,
      durationMs: 0,
      outcome: 'ok',
      keyFingerprint: null,
      ...extra,
    });
    try {
      await storage.bootstrap({
        user: owner,
        workspace,
        grant,
        tokens: [adminToken.row, mcpToken.row],
        audits: [
          audited('user.create', owner.id),
          audited('workspace.create', workspace.id, { workspaceId: workspace.id }),
          audited('grant.create', grant.id, { workspaceId: workspace.id }),
          audited('token.create', adminToken.row.id),
          audited('token.create', mcpToken.row.id),
        ],
      });
    } catch (error) {
      // Someone initialised the database between the check and the write: nothing was written.
      if (error instanceof StorageConflictError) throw alreadyInitialised;
      throw error;
    }
    const result = {
      user: { id: owner.id, name: owner.name, email: owner.email, role: owner.role },
      workspace: { id: workspace.id, name: workspace.name },
      adminToken: {
        id: adminToken.row.id,
        prefix: adminToken.row.prefix,
        scope: 'admin',
        expiresAt: adminToken.row.expiresAt,
        token: adminToken.token,
      },
      mcpToken: {
        id: mcpToken.row.id,
        prefix: mcpToken.row.prefix,
        scope: 'mcp',
        expiresAt: mcpToken.row.expiresAt,
        token: mcpToken.token,
      },
    };
    out.result(result, () => [
      `Initialised ${plain(local.path)}.`,
      `Owner:     ${plain(owner.name)} (${owner.id})`,
      `Workspace: ${workspace.name} (served at /mcp/${workspace.name}; it has no scopes yet)`,
      '',
      'Two device tokens for the owner. Each is shown once; store both now, they cannot be read again.',
      '',
      'ADMIN token (scope admin: the admin API and `admin --server`, set it as LB_ADMIN_TOKEN; never put it in an agent configuration):',
      adminToken.token,
      '',
      'MCP token (scope mcp: for the MCP client configuration of this owner):',
      mcpToken.token,
      '',
      'Next: add a credential and a scope, attach it to the workspace:',
      '  livesearch-bridge admin credentials create --name <name> --key-stdin',
      `  livesearch-bridge admin scopes create --name <scope> --api search --environment-id <id> --credential <name>`,
      `  livesearch-bridge admin workspaces set-scopes ${workspace.name} --scopes <scope>`,
    ]);
    return 0;
  } finally {
    await local.close();
  }
}

/** `livesearch-bridge rotate-keys [--batch-size N]`: re-seals every stored key under the first master key. */
export async function rotateKeysCommand(argv: readonly string[], io: Io): Promise<number> {
  const json = argv.includes('--json');
  try {
    if (argv.includes('--help')) {
      io.out(
        'Usage: livesearch-bridge rotate-keys [--batch-size N] [--json]\nPut the new master key FIRST in LB_MASTER_KEY (or the key file), keep the old one after it, run this, restart every running server with the new key first, run this once more, and only then drop the old key.',
      );
      return 0;
    }
    const parsed = parseAll(argv);
    if (parsed.positionals.length > 0) throw new UsageError('rotate-keys takes no arguments.');
    checkFlags(parsed, ['batch-size']);
    if (str(parsed, 'server') !== undefined || str(parsed, 'as') !== undefined) {
      throw new UsageError('rotate-keys works on the local database only.');
    }
    const batchSize = intFlag(parsed, 'batch-size', 1, 1000);
    const local = await openLocal(io.env, (t) => io.err(t));
    try {
      // One audit row per batch of re-seals, written in that batch (ADR-0015); the final scan reads the database.
      const result = await rotate(local.storage, local.ring, {
        ...(batchSize === undefined ? {} : { batchSize }),
        audit: {
          at: Date.now(),
          requestId: crypto.randomUUID(),
          userId: null,
          tokenId: 'local-cli',
          workspaceId: null,
          scopes: [],
          action: 'admin',
          name: 'keys.rotate',
          target: null,
          argNames: batchSize === undefined ? [] : ['batch-size'],
          upstreamRequests: 0,
          durationMs: 0,
          outcome: 'ok',
          keyFingerprint: null,
        },
      });
      printer(io, json).result(result, () => [
        `Checked ${result.checked}, re-sealed ${result.resealed}, already current ${result.skipped}, changed meanwhile ${result.conflicts}, failed ${result.failed}.`,
        ...(result.remaining === 0
          ? [
              'Every stored key is sealed under the first master key.',
              'Before dropping the old key: restart every running server with the new key first (a server still on the old key seals new credentials with it), then run rotate-keys once more; drop the old key only when that run also reports every key sealed under the first master key.',
            ]
          : [
              `${result.remaining} stored key${result.remaining === 1 ? ' is' : 's are'} still not sealed under the first master key${
                result.failed > 0
                  ? ' (some could not be opened with the configured master keys and were left untouched)'
                  : result.conflicts > 0
                    ? ' (some changed while this ran: run it again)'
                    : ''
              }. Keep the old key.`,
            ]),
      ]);
      return result.remaining > 0 ? 1 : 0;
    } finally {
      await local.close();
    }
  } catch (error) {
    return report(error, io, json);
  }
}
