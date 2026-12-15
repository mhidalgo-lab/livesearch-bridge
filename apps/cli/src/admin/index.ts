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
import type {
  Audited,
  DeviceTokenRow,
  GrantRow,
  NewAuditRow,
  UserRow,
  WorkspaceRow,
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
  --server <url>    Remote target: a team server, with the admin token in LB_ADMIN_TOKEN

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
        'Set LB_ADMIN_TOKEN to an admin device token for --server. A token is never taken from an argument.',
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

/** First run on a new database: migrate, the first owner, a workspace, the owner's grant and a device token. */
async function init(
  args: ReturnType<typeof parseAll>,
  io: Io,
  out: ReturnType<typeof printer>,
  warn: (t: string) => void,
): Promise<number> {
  const local = await openLocal(io.env, warn);
  try {
    const { storage } = local;
    if ((await storage.listUsers()).length > 0) {
      throw new UsageError(
        'This database already has users, so init does nothing. Use the other admin commands.',
      );
    }
    const now = Date.now();
    const id = (): string => uuidV4(webCryptoRandom);
    const requestId = id();
    const email = str(args, 'email')?.trim().toLowerCase();
    const owner: UserRow = {
      id: id(),
      email: email === undefined || email === '' ? null : email,
      name: str(args, 'name')?.trim() || 'Owner',
      role: 'owner',
      disabledAt: null,
      createdAt: now,
    };
    const wsName = str(args, 'workspace') ?? 'default';
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(wsName))
      throw new UsageError('--workspace must be lowercase letters, digits, - or _.');
    const workspace: WorkspaceRow = {
      id: id(),
      name: wsName,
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
    const generated = await generateToken((n) => webCryptoRandom.bytes(n));
    const token: DeviceTokenRow = {
      id: id(),
      userId: owner.id,
      name: 'init',
      prefix: generated.prefix,
      hash: generated.hash,
      createdAt: now,
      expiresAt: now + 90 * 86_400_000,
      lastUsedAt: null,
      revokedAt: null,
    };
    const audited = (name: string, target: string, extra: Partial<NewAuditRow> = {}): Audited => ({
      audit: {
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
      },
    });
    await storage.createUser(owner, audited('user.create', owner.id));
    await storage.createWorkspace(
      workspace,
      [],
      audited('workspace.create', workspace.id, { workspaceId: workspace.id }),
    );
    await storage.createGrant(grant, audited('grant.create', grant.id, { workspaceId: workspace.id }));
    await storage.createToken(token, audited('token.create', token.id));
    const result = {
      user: { id: owner.id, name: owner.name, email: owner.email, role: owner.role },
      workspace: { id: workspace.id, name: workspace.name },
      token: { id: token.id, prefix: token.prefix, expiresAt: token.expiresAt, token: generated.token },
    };
    out.result(result, () => [
      `Initialised ${plain(local.path)}.`,
      `Owner:     ${owner.name} (${owner.id})`,
      `Workspace: ${workspace.name} (served at /mcp/${workspace.name}; it has no scopes yet)`,
      '',
      'Device token for the owner (shown once; store it now, it cannot be read again):',
      generated.token,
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
        'Usage: livesearch-bridge rotate-keys [--batch-size N] [--json]\nPut the new master key FIRST in LB_MASTER_KEY (or the key file), keep the old one after it, run this, then drop the old key.',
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
      const result = await rotate(local.storage, local.ring, batchSize === undefined ? {} : { batchSize });
      await local.storage.appendAudit({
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
        outcome: result.failed > 0 ? 'LB_INTERNAL' : 'ok',
        keyFingerprint: null,
      });
      printer(io, json).result(result, () => [
        `Checked ${result.checked}, re-sealed ${result.resealed}, already current ${result.skipped}, failed ${result.failed}.`,
        ...(result.failed > 0
          ? [
              'Some keys could not be opened with the configured master keys; they were left untouched. Keep the old key until they are fixed.',
            ]
          : result.resealed + result.skipped === result.checked
            ? ['Every stored key is sealed under the first master key; the old key can be dropped.']
            : []),
      ]);
      return result.failed > 0 ? 1 : 0;
    } finally {
      await local.close();
    }
  } catch (error) {
    return report(error, io, json);
  }
}
