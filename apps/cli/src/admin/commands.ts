// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge admin <resource> <verb>`: each command is a thin client of one admin API route.
import type { UserRow } from '@livesearch-bridge/storage';
import type { Io } from '../main.ts';
import { bool, intFlag, listFlag, oneArg, type Parsed, str, UsageError } from './args.ts';
import { type AdminClient, ApiError, call } from './client.ts';
import type { LocalContext } from './local.ts';
import { monitorCommands } from './monitors.ts';
import { fields, type Printer, plain, table } from './output.ts';
import { SCOPE_TRANSFER_COMMANDS } from './scopes-transfer.ts';
import { readKey, type SecretSource } from './secret-input.ts';

export interface Ctx {
  readonly client: AdminClient;
  readonly out: Printer;
  readonly io: Io;
  readonly secrets: SecretSource;
  readonly readFile: (path: string) => string;
  /** Present for the local target only. */
  readonly local: LocalContext | undefined;
  readonly operator: UserRow | undefined;
}

/** Exit code; undefined means 0. */
type Handler = (p: Parsed, ctx: Ctx) => Promise<number | undefined>;
interface Command {
  readonly flags: readonly string[];
  readonly usage: string;
  readonly run: Handler;
}

type Item = Record<string, unknown> & { id: string };
const get = (ctx: Ctx, path: string): Promise<unknown> => call(ctx.client, 'GET', path);

async function items(ctx: Ctx, path: string): Promise<Item[]> {
  return ((await get(ctx, path)) as { items: Item[] }).items;
}

/** A record by id or by one of its unique names (an exact match; the API decides everything else). */
async function find(
  ctx: Ctx,
  collection: string,
  what: string,
  ref: string,
  keys: readonly string[],
): Promise<Item> {
  const wanted = ref.toLowerCase();
  const found = (await items(ctx, `/${collection}`)).find((i) =>
    keys.some((k) => {
      const v = i[k];
      return typeof v === 'string' && (k === 'email' ? v === wanted : v === ref);
    }),
  );
  if (found === undefined)
    throw new ApiError(404, 'LB_NOT_FOUND', `There is no ${what} "${plain(ref).slice(0, 64)}".`);
  return found;
}
const findUser = async (ctx: Ctx, ref: string): Promise<Item> =>
  ref === 'me'
    ? ((await get(ctx, '/me')) as { user: Item }).user
    : find(ctx, 'users', 'user', ref, ['id', 'email']);
const findCredential = (ctx: Ctx, ref: string): Promise<Item> =>
  find(ctx, 'credentials', 'credential', ref, ['id', 'name']);
const findScope = (ctx: Ctx, ref: string): Promise<Item> => find(ctx, 'scopes', 'scope', ref, ['id', 'name']);
const findWorkspace = (ctx: Ctx, ref: string): Promise<Item> =>
  find(ctx, 'workspaces', 'workspace', ref, ['id', 'name']);

const orNone = <T>(value: string | undefined, parse: (v: string) => T): T | null | undefined =>
  value === undefined ? undefined : value === 'none' ? null : parse(value);

function describeCheck(check: unknown): string[] {
  if (check === null || check === undefined) return [];
  const c = check as { ok: boolean; code: string | null; message: string; scope: string };
  return [
    `check (scope ${c.scope}): ${c.ok ? 'ok' : `failed${c.code ? ` ${c.code}` : ''}`} - ${plain(c.message)}`,
  ];
}

function fileJson(ctx: Ctx, p: Parsed): Record<string, unknown> | undefined {
  const path = str(p, 'file');
  if (path === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(ctx.readFile(path));
  } catch {
    throw new UsageError('--file must be a readable JSON file.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new UsageError('--file must hold a JSON object.');
  return value as Record<string, unknown>;
}

// ---- scope flags
const SCOPE_FLAGS = [
  'file',
  'api',
  'environment',
  'environment-id',
  'website-code',
  'store-code',
  'store-view-code',
  'customer-group',
  'region',
  'tenant-id',
  'view-id',
  'price-book-id',
  'storefront-url',
] as const;
const SCOPE_FIELD: Record<string, string> = {
  api: 'api',
  environment: 'environment',
  'environment-id': 'environmentId',
  'website-code': 'websiteCode',
  'store-code': 'storeCode',
  'store-view-code': 'storeViewCode',
  'customer-group': 'customerGroup',
  region: 'region',
  'tenant-id': 'tenantId',
  'view-id': 'viewId',
  'price-book-id': 'priceBookId',
};

function scopeConfigFrom(p: Parsed, base: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, unknown> = { ...base };
  for (const [flag, field] of Object.entries(SCOPE_FIELD)) {
    const v = str(p, flag);
    if (v !== undefined) config[field] = v;
  }
  const url = str(p, 'storefront-url');
  if (url !== undefined) {
    const current = (config['storefront'] ?? {}) as Record<string, unknown>;
    config['storefront'] = { ...current, url };
  }
  return config;
}

/** The scope config from a file whose extra keys `name` and `credential` belong to the command, not the config. */
function splitScopeFile(file: Record<string, unknown> | undefined): {
  config: Record<string, unknown>;
  name?: string;
  credential?: string;
} {
  if (file === undefined) return { config: {} };
  const { name, credential, ...config } = file;
  return {
    config,
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof credential === 'string' ? { credential } : {}),
  };
}

// ---- tokens
function tokenLines(t: Record<string, unknown>): string[] {
  const lines = fields(t, [
    'id',
    'userId',
    'name',
    'scope',
    'prefix',
    'createdAt',
    'expiresAt',
    'lastUsedAt',
    'revokedAt',
  ]);
  return typeof t['token'] === 'string'
    ? [...lines, '', 'Token (shown once; store it now, it cannot be read again):', String(t['token'])]
    : lines;
}

// ---- command table
export const COMMANDS: Readonly<Record<string, Command>> = {
  'users list': {
    flags: [],
    usage: 'users list',
    async run(_p, ctx) {
      const data = await get(ctx, '/users');
      ctx.out.result(data, () =>
        table((data as { items: Item[] }).items, ['id', 'name', 'email', 'role', 'disabled']),
      );
      return undefined;
    },
  },
  'users create': {
    flags: ['name', 'email', 'role'],
    usage: 'users create --name <name> [--email <e>] [--role member|admin|owner]',
    async run(p, ctx) {
      const name = str(p, 'name');
      if (name === undefined) throw new UsageError('--name is required.');
      const body = {
        name,
        ...(str(p, 'email') === undefined ? {} : { email: str(p, 'email') }),
        ...(str(p, 'role') === undefined ? {} : { role: str(p, 'role') }),
      };
      const data = (await call(ctx.client, 'POST', '/users', body)) as Record<string, unknown>;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'users update': {
    flags: ['name', 'email', 'role', 'disable', 'enable'],
    usage: 'users update <id|email> [--name <n>] [--email <e|none>] [--role <r>] [--disable|--enable]',
    async run(p, ctx) {
      const user = await findUser(ctx, oneArg(p, 'user'));
      if (bool(p, 'disable') && bool(p, 'enable')) throw new UsageError('Choose --disable or --enable.');
      const body: Record<string, unknown> = {};
      if (str(p, 'name') !== undefined) body['name'] = str(p, 'name');
      const email = orNone(str(p, 'email'), (v) => v);
      if (email !== undefined) body['email'] = email;
      if (str(p, 'role') !== undefined) body['role'] = str(p, 'role');
      if (bool(p, 'disable')) body['disabled'] = true;
      if (bool(p, 'enable')) body['disabled'] = false;
      const data = (await call(ctx.client, 'PATCH', `/users/${user.id}`, body)) as Record<string, unknown>;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'users disable': {
    flags: [],
    usage: 'users disable <id|email>',
    async run(p, ctx) {
      const user = await findUser(ctx, oneArg(p, 'user'));
      const data = (await call(ctx.client, 'PATCH', `/users/${user.id}`, { disabled: true })) as Record<
        string,
        unknown
      >;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'users delete': {
    flags: [],
    usage: 'users delete <id|email>',
    async run(p, ctx) {
      const user = await findUser(ctx, oneArg(p, 'user'));
      await call(ctx.client, 'DELETE', `/users/${user.id}`);
      ctx.out.result({ ok: true }, () => [`Deleted user ${user.id}.`]);
      return undefined;
    },
  },

  'tokens list': {
    flags: [],
    usage: 'tokens list <user|me>',
    async run(p, ctx) {
      const user = await findUser(ctx, oneArg(p, 'user'));
      const data = await get(ctx, `/users/${user.id}/tokens`);
      ctx.out.result(data, () =>
        table((data as { items: Item[] }).items, [
          'id',
          'prefix',
          'name',
          'scope',
          'expiresAt',
          'lastUsedAt',
          'revokedAt',
        ]),
      );
      return undefined;
    },
  },
  'tokens create': {
    flags: ['name', 'days', 'scope'],
    usage:
      'tokens create <user|me> --name <name> [--days 1-365] [--scope mcp|admin]   (admin: owners and admins only)',
    async run(p, ctx) {
      const user = await findUser(ctx, oneArg(p, 'user'));
      const name = str(p, 'name');
      if (name === undefined) throw new UsageError('--name is required.');
      const days = intFlag(p, 'days', 1, 365);
      const scope = str(p, 'scope');
      if (scope !== undefined && scope !== 'mcp' && scope !== 'admin')
        throw new UsageError('--scope must be mcp (for agent configurations) or admin.');
      const data = (await call(ctx.client, 'POST', `/users/${user.id}/tokens`, {
        name,
        ...(scope === undefined ? {} : { scope }),
        ...(days === undefined ? {} : { expiresInDays: days }),
      })) as Record<string, unknown>;
      ctx.out.result(data, () => tokenLines(data));
      return undefined;
    },
  },
  'tokens revoke': {
    flags: ['user'],
    usage: 'tokens revoke <token-id|prefix> [--user <user|me>]',
    async run(p, ctx) {
      const ref = oneArg(p, 'token id or prefix');
      let id = ref;
      if (/^[a-z2-7]{8}$/.test(ref)) {
        const user = await findUser(ctx, str(p, 'user') ?? 'me');
        const token = (await items(ctx, `/users/${user.id}/tokens`)).find((t) => t['prefix'] === ref);
        if (token === undefined)
          throw new ApiError(404, 'LB_NOT_FOUND', 'There is no token with this prefix for that user.');
        id = token.id;
      }
      await call(ctx.client, 'DELETE', `/tokens/${encodeURIComponent(id)}`);
      ctx.out.result({ ok: true }, () => ['Token revoked.']);
      return undefined;
    },
  },
  'setup-code': {
    flags: ['user', 'minutes'],
    usage: 'setup-code [--user <id|email>] [--minutes N]',
    async run(p, ctx) {
      const minutes = intFlag(p, 'minutes', 5, 120);
      const ref = str(p, 'user');
      const user = ref === undefined ? undefined : await findUser(ctx, ref);
      const data = (await call(ctx.client, 'POST', '/setup-codes', {
        ...(user === undefined ? {} : { userId: user.id }),
        ...(minutes === undefined ? {} : { minutes }),
      })) as { code: string; expiresAt: number };
      ctx.out.result(data, () => [
        'Setup code (shown once; it works once):',
        data.code,
        `Valid until ${new Date(data.expiresAt).toISOString()}.`,
        'Open /auth/setup on the server, type the code into the form, and sign in with the provider that should be bound to this account.',
      ]);
      return undefined;
    },
  },
  'tokens revoke-all': {
    flags: [],
    usage: 'tokens revoke-all <user|me>',
    async run(p, ctx) {
      const user = await findUser(ctx, oneArg(p, 'user'));
      const data = (await call(ctx.client, 'POST', `/users/${user.id}/tokens/revoke-all`, undefined)) as {
        revoked: number;
      };
      ctx.out.result(data, () => [`Revoked ${data.revoked} token${data.revoked === 1 ? '' : 's'}.`]);
      return undefined;
    },
  },

  'credentials list': {
    flags: [],
    usage: 'credentials list',
    async run(_p, ctx) {
      const data = await get(ctx, '/credentials');
      ctx.out.result(data, () =>
        table((data as { items: Item[] }).items, ['id', 'name', 'hint', 'status', 'statusCode', 'checkedAt']),
      );
      return undefined;
    },
  },
  'credentials create': {
    flags: ['name', 'scope', 'file', 'key-stdin'],
    usage: 'credentials create --name <name> [--key-stdin] [--scope <name> | --file scope.json]',
    async run(p, ctx) {
      const name = str(p, 'name');
      if (name === undefined) throw new UsageError('--name is required.');
      const probe = probeBody(p, ctx);
      const key = await readKey(ctx.secrets, bool(p, 'key-stdin'), 'Storefront API key');
      const data = (await call(ctx.client, 'POST', '/credentials', {
        name,
        key,
        ...(probe === undefined ? {} : { probe }),
      })) as Record<string, unknown>;
      ctx.out.result(data, () => [...fields(withoutCheck(data)), ...describeCheck(data['check'])]);
      return checkExit(data['check']);
    },
  },
  'credentials set-key': {
    flags: ['scope', 'file', 'key-stdin'],
    usage: 'credentials set-key <name|id> [--key-stdin] [--scope <name> | --file scope.json]',
    async run(p, ctx) {
      const cred = await findCredential(ctx, oneArg(p, 'credential'));
      const probe = probeBody(p, ctx);
      const key = await readKey(ctx.secrets, bool(p, 'key-stdin'), 'New storefront API key');
      const data = (await call(ctx.client, 'PUT', `/credentials/${cred.id}/key`, {
        key,
        ...(probe === undefined ? {} : { probe }),
      })) as Record<string, unknown>;
      ctx.out.result(data, () => [...fields(withoutCheck(data)), ...describeCheck(data['check'])]);
      return checkExit(data['check']);
    },
  },
  'credentials test': {
    flags: ['scope', 'file'],
    usage: 'credentials test <name|id> [--scope <name> | --file scope.json]',
    async run(p, ctx) {
      const cred = await findCredential(ctx, oneArg(p, 'credential'));
      const probe = probeBody(p, ctx);
      const data = (await call(ctx.client, 'POST', `/credentials/${cred.id}/test`, probe)) as Record<
        string,
        unknown
      >;
      ctx.out.result(data, () => describeCheck(data));
      return checkExit(data);
    },
  },
  'credentials delete': {
    flags: [],
    usage: 'credentials delete <name|id>',
    async run(p, ctx) {
      const cred = await findCredential(ctx, oneArg(p, 'credential'));
      await call(ctx.client, 'DELETE', `/credentials/${cred.id}`);
      ctx.out.result({ ok: true }, () => [`Deleted credential ${cred['name']}.`]);
      return undefined;
    },
  },

  'scopes list': {
    flags: [],
    usage: 'scopes list',
    async run(_p, ctx) {
      const data = await get(ctx, '/scopes');
      ctx.out.result(data, () =>
        table(
          (data as { items: Item[] }).items.map((s) => ({
            ...s,
            api: (s['config'] as Record<string, unknown>)['api'],
            environment: (s['config'] as Record<string, unknown>)['environment'],
          })),
          ['id', 'name', 'api', 'environment', 'credentialId'],
        ),
      );
      return undefined;
    },
  },
  'scopes create': {
    flags: ['name', ...SCOPE_FLAGS, 'credential'],
    usage:
      'scopes create --name <name> [--file scope.json] [--api catalog-service|search|optimizer] [--environment ...] [--environment-id ...] ... [--credential <name|id>]',
    async run(p, ctx) {
      const file = splitScopeFile(fileJson(ctx, p));
      const name = str(p, 'name') ?? file.name;
      if (name === undefined) throw new UsageError('--name is required.');
      const credRef = str(p, 'credential') ?? file.credential;
      const credentialId = credRef === undefined ? undefined : (await findCredential(ctx, credRef)).id;
      const body = {
        name,
        config: scopeConfigFrom(p, file.config),
        ...(credentialId === undefined ? {} : { credentialId }),
      };
      const data = (await call(ctx.client, 'POST', '/scopes', body)) as Record<string, unknown>;
      ctx.out.result(data, () => [
        ...fields(withoutCheck(data), ['id', 'name', 'credentialId']),
        ...describeCheck(data['check']),
      ]);
      return checkExit(data['check']);
    },
  },
  'scopes update': {
    flags: [...SCOPE_FLAGS, 'credential', 'no-credential', 'admin-writes'],
    usage:
      'scopes update <name|id> [scope flags | --file scope.json] [--credential <name|id> | --no-credential] [--admin-writes on|off]',
    async run(p, ctx) {
      const scope = await findScope(ctx, oneArg(p, 'scope'));
      if (str(p, 'credential') !== undefined && bool(p, 'no-credential'))
        throw new UsageError('Choose --credential or --no-credential.');
      const file = splitScopeFile(fileJson(ctx, p));
      const changesConfig = SCOPE_FLAGS.some((f) => p.flags[f] !== undefined);
      const body: Record<string, unknown> = {};
      if (changesConfig) {
        const base =
          p.flags['file'] === undefined ? (scope['config'] as Record<string, unknown>) : file.config;
        body['config'] = scopeConfigFrom(p, base);
      }
      const credRef = str(p, 'credential') ?? file.credential;
      if (credRef !== undefined) body['credentialId'] = (await findCredential(ctx, credRef)).id;
      if (bool(p, 'no-credential')) body['credentialId'] = null;
      const adminWrites = str(p, 'admin-writes');
      if (adminWrites !== undefined) {
        if (adminWrites !== 'on' && adminWrites !== 'off')
          throw new UsageError('--admin-writes must be on or off.');
        body['adminWrites'] = adminWrites === 'on';
      }
      if (Object.keys(body).length === 0)
        throw new UsageError('Nothing to change: give a scope flag, --file, --credential or --admin-writes.');
      const data = (await call(ctx.client, 'PATCH', `/scopes/${scope.id}`, body)) as Record<string, unknown>;
      ctx.out.result(data, () => [
        ...fields(withoutCheck(data), ['id', 'name', 'credentialId', 'adminWrites']),
        ...describeCheck(data['check']),
      ]);
      return checkExit(data['check']);
    },
  },
  'scopes delete': {
    flags: [],
    usage: 'scopes delete <name|id>',
    async run(p, ctx) {
      const scope = await findScope(ctx, oneArg(p, 'scope'));
      await call(ctx.client, 'DELETE', `/scopes/${scope.id}`);
      ctx.out.result({ ok: true }, () => [`Deleted scope ${scope['name']}.`]);
      return undefined;
    },
  },

  'workspaces list': {
    flags: [],
    usage: 'workspaces list',
    async run(_p, ctx) {
      const data = await get(ctx, '/workspaces');
      ctx.out.result(data, () =>
        table((data as { items: Item[] }).items, [
          'id',
          'name',
          'mode',
          'groups',
          'callBudget',
          'scopes',
          'disabled',
        ]),
      );
      return undefined;
    },
  },
  'workspaces create': {
    flags: ['name', 'mode', 'groups', 'tools', 'call-budget', 'daily-quota', 'default-scope', 'scopes'],
    usage:
      'workspaces create --name <name> [--mode stored|pass-through] [--groups a,b] [--tools a,b] [--call-budget N] [--daily-quota N] [--default-scope S] [--scopes a,b]',
    async run(p, ctx) {
      const name = str(p, 'name');
      if (name === undefined) throw new UsageError('--name is required.');
      const data = (await call(ctx.client, 'POST', '/workspaces', { name, ...workspaceFields(p) })) as Record<
        string,
        unknown
      >;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'workspaces update': {
    flags: [
      'mode',
      'groups',
      'tools',
      'call-budget',
      'daily-quota',
      'default-scope',
      'disable',
      'enable',
      'write-policy',
    ],
    usage:
      'workspaces update <name|id> [--mode m] [--groups a,b] [--tools a,b|all] [--call-budget N] [--daily-quota N|none] [--default-scope S|none] [--disable|--enable] [--write-policy off|requester|requester-prompt|second-person]',
    async run(p, ctx) {
      const ws = await findWorkspace(ctx, oneArg(p, 'workspace'));
      if (bool(p, 'disable') && bool(p, 'enable')) throw new UsageError('Choose --disable or --enable.');
      const body: Record<string, unknown> = workspaceFields(p);
      delete body['scopes'];
      if (bool(p, 'disable')) body['disabled'] = true;
      if (bool(p, 'enable')) body['disabled'] = false;
      const writePolicy = str(p, 'write-policy');
      if (writePolicy !== undefined) body['writePolicy'] = writePolicy;
      if (Object.keys(body).length === 0) throw new UsageError('Nothing to change.');
      const data = (await call(ctx.client, 'PATCH', `/workspaces/${ws.id}`, body)) as Record<string, unknown>;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'workspaces set-scopes': {
    flags: ['scopes'],
    usage: 'workspaces set-scopes <name|id> --scopes a,b',
    async run(p, ctx) {
      const ws = await findWorkspace(ctx, oneArg(p, 'workspace'));
      const scopes = listFlag(p, 'scopes');
      if (scopes === undefined)
        throw new UsageError('--scopes is required (a comma-separated list; empty for none).');
      const data = (await call(ctx.client, 'PUT', `/workspaces/${ws.id}/scopes`, { scopes })) as Record<
        string,
        unknown
      >;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'workspaces delete': {
    flags: [],
    usage: 'workspaces delete <name|id>',
    async run(p, ctx) {
      const ws = await findWorkspace(ctx, oneArg(p, 'workspace'));
      await call(ctx.client, 'DELETE', `/workspaces/${ws.id}`);
      ctx.out.result({ ok: true }, () => [`Deleted workspace ${ws['name']}.`]);
      return undefined;
    },
  },

  'grants list': {
    flags: ['workspace', 'user'],
    usage: 'grants list [--workspace <name|id>] [--user <id|email>]',
    async run(p, ctx) {
      const q = new URLSearchParams();
      if (str(p, 'workspace') !== undefined)
        q.set('workspaceId', (await findWorkspace(ctx, str(p, 'workspace') as string)).id);
      if (str(p, 'user') !== undefined) q.set('userId', (await findUser(ctx, str(p, 'user') as string)).id);
      const data = await get(ctx, `/grants${q.size > 0 ? `?${q}` : ''}`);
      ctx.out.result(data, () =>
        table((data as { items: Item[] }).items, [
          'id',
          'workspaceId',
          'userId',
          'scopes',
          'groups',
          'tools',
          'callBudget',
          'dailyQuota',
        ]),
      );
      return undefined;
    },
  },
  'grants create': {
    flags: ['workspace', 'user', 'scopes', 'groups', 'tools', 'call-budget', 'daily-quota'],
    usage:
      'grants create --workspace <name|id> --user <id|email> [--scopes a,b] [--groups a,b] [--tools a,b] [--call-budget N] [--daily-quota N|none]',
    async run(p, ctx) {
      if (str(p, 'workspace') === undefined || str(p, 'user') === undefined)
        throw new UsageError('--workspace and --user are required.');
      const body = {
        workspaceId: (await findWorkspace(ctx, str(p, 'workspace') as string)).id,
        userId: (await findUser(ctx, str(p, 'user') as string)).id,
        ...narrowing(p),
      };
      const data = (await call(ctx.client, 'POST', '/grants', body)) as Record<string, unknown>;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'grants update': {
    flags: ['scopes', 'groups', 'tools', 'call-budget', 'daily-quota', 'reset'],
    usage:
      'grants update <id> [--scopes a,b] [--groups a,b] [--tools a,b] [--call-budget N] [--daily-quota N|none] [--reset scopes,groups,tools,call-budget,daily-quota]',
    async run(p, ctx) {
      const id = oneArg(p, 'grant id');
      const body: Record<string, unknown> = narrowing(p);
      for (const name of listFlag(p, 'reset') ?? []) {
        const field = {
          scopes: 'scopes',
          groups: 'groups',
          tools: 'tools',
          'call-budget': 'callBudget',
          'daily-quota': 'dailyQuota',
        }[name];
        if (field === undefined)
          throw new UsageError('--reset takes scopes, groups, tools, call-budget or daily-quota.');
        body[field] = null;
      }
      if (Object.keys(body).length === 0) throw new UsageError('Nothing to change.');
      const data = (await call(ctx.client, 'PATCH', `/grants/${encodeURIComponent(id)}`, body)) as Record<
        string,
        unknown
      >;
      ctx.out.result(data, () => fields(data));
      return undefined;
    },
  },
  'grants delete': {
    flags: [],
    usage: 'grants delete <id>',
    async run(p, ctx) {
      await call(ctx.client, 'DELETE', `/grants/${encodeURIComponent(oneArg(p, 'grant id'))}`);
      ctx.out.result({ ok: true }, () => ['Grant removed.']);
      return undefined;
    },
  },

  'usage users': {
    flags: ['workspace', 'from', 'to'],
    usage: 'usage users [--workspace <name|id>] [--from YYYY-MM-DD] [--to YYYY-MM-DD]',
    async run(p, ctx) {
      const q = new URLSearchParams();
      if (str(p, 'workspace') !== undefined)
        q.set('workspace', (await findWorkspace(ctx, str(p, 'workspace') as string)).id);
      for (const flag of ['from', 'to'] as const) {
        const v = str(p, flag);
        if (v !== undefined) q.set(flag, v);
      }
      const data = await get(ctx, `/usage/users${q.size > 0 ? `?${q}` : ''}`);
      ctx.out.result(data, () =>
        table((data as { items: Item[] }).items, [
          'day',
          'workspaceId',
          'userName',
          'calls',
          'upstreamRequests',
        ]),
      );
      return undefined;
    },
  },
  'usage me': {
    flags: [],
    usage: 'usage me',
    async run(_p, ctx) {
      const data = await get(ctx, '/me/usage');
      ctx.out.result(data, () =>
        table((data as { workspaces: Item[] }).workspaces, [
          'workspace',
          'usedToday',
          'dailyQuota',
          'workspaceDailyQuota',
        ]),
      );
      return undefined;
    },
  },

  ...SCOPE_TRANSFER_COMMANDS,
  ...monitorCommands({
    workspaceId: async (ctx, ref) => (await findWorkspace(ctx, ref)).id,
    fileJson,
  }),

  'audit list': {
    flags: ['user', 'workspace', 'action', 'since', 'until', 'limit', 'before-id'],
    usage:
      'audit list [--user u] [--workspace w] [--action tool|admin|auth] [--since <date|ms>] [--until <date|ms>] [--limit N] [--before-id N]',
    async run(p, ctx) {
      const q = new URLSearchParams();
      if (str(p, 'user') !== undefined) q.set('userId', (await findUser(ctx, str(p, 'user') as string)).id);
      if (str(p, 'workspace') !== undefined)
        q.set('workspaceId', (await findWorkspace(ctx, str(p, 'workspace') as string)).id);
      if (str(p, 'action') !== undefined) q.set('action', str(p, 'action') as string);
      for (const [flag, param] of [
        ['since', 'since'],
        ['until', 'until'],
      ] as const) {
        const v = str(p, flag);
        if (v !== undefined) q.set(param, String(timeFlag(flag, v)));
      }
      const limit = intFlag(p, 'limit', 1, 1000);
      if (limit !== undefined) q.set('limit', String(limit));
      const before = intFlag(p, 'before-id', 1, 999_999_999);
      if (before !== undefined) q.set('beforeId', String(before));
      const data = (await get(ctx, `/audit${q.size > 0 ? `?${q}` : ''}`)) as {
        items: Array<Record<string, unknown>>;
        nextBeforeId: number | null;
      };
      ctx.out.result(data, () => [
        ...table(data.items, ['id', 'at', 'action', 'name', 'userId', 'target', 'outcome']),
        ...(data.nextBeforeId === null ? [] : [`(more: --before-id ${data.nextBeforeId})`]),
      ]);
      return undefined;
    },
  },
  'audit purge': {
    flags: ['older-than-days'],
    usage: 'audit purge --older-than-days <N>   (local database only)',
    async run(p, ctx) {
      if (ctx.local === undefined || ctx.operator === undefined) {
        throw new UsageError('audit purge works on the local database only (it has no remote API).');
      }
      const days = intFlag(p, 'older-than-days', 1, 3650);
      if (days === undefined) throw new UsageError('--older-than-days is required.');
      const now = Date.now();
      // The audit row goes in the same batch as the first chunk of deletes; it is newer than the cutoff, so it stays.
      const purged = await ctx.local.storage.purgeAudit(now - days * 86_400_000, {
        at: now,
        requestId: crypto.randomUUID(),
        userId: ctx.operator.id,
        tokenId: 'local-cli',
        workspaceId: null,
        scopes: [],
        action: 'admin',
        name: 'audit.purge',
        target: null,
        argNames: ['older-than-days'],
        upstreamRequests: 0,
        durationMs: 0,
        outcome: 'ok',
        keyFingerprint: null,
      });
      ctx.out.result({ purged }, () => [
        `Deleted ${purged} audit row${purged === 1 ? '' : 's'} older than ${days} days.`,
      ]);
      return undefined;
    },
  },
};

function withoutCheck(data: Record<string, unknown>): Record<string, unknown> {
  const { check: _c, ...rest } = data;
  return rest;
}

/** A failed check is a failed command, so scripts can rely on the exit code. */
function checkExit(check: unknown): number | undefined {
  return check !== null && check !== undefined && (check as { ok?: boolean }).ok === false ? 1 : undefined;
}

function probeBody(p: Parsed, ctx: Ctx): Record<string, unknown> | undefined {
  const scope = str(p, 'scope');
  const file = fileJson(ctx, p);
  if (scope !== undefined && file !== undefined) throw new UsageError('Give --scope or --file, not both.');
  if (scope !== undefined) return { scope };
  if (file !== undefined) return { config: splitScopeFile(file).config };
  return undefined;
}

function timeFlag(name: string, v: string): number {
  if (/^\d{10,16}$/.test(v)) return Number(v);
  const t = Date.parse(v);
  if (Number.isNaN(t))
    throw new UsageError(`--${name} must be a date such as 2026-01-31 or epoch milliseconds.`);
  return t;
}

function narrowing(p: Parsed): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const scopes = listFlag(p, 'scopes');
  const groups = listFlag(p, 'groups');
  const tools = listFlag(p, 'tools');
  const budget = intFlag(p, 'call-budget', 1, 100);
  if (scopes !== undefined) body['scopes'] = scopes;
  if (groups !== undefined) body['groups'] = groups;
  if (tools !== undefined) body['tools'] = tools;
  if (budget !== undefined) body['callBudget'] = budget;
  const quota = orNone(str(p, 'daily-quota'), () => intFlag(p, 'daily-quota', 1, 100_000_000));
  if (quota !== undefined) body['dailyQuota'] = quota;
  return body;
}

function workspaceFields(p: Parsed): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (str(p, 'mode') !== undefined) body['mode'] = str(p, 'mode');
  const groups = listFlag(p, 'groups');
  if (groups !== undefined) body['groups'] = groups;
  const toolsRaw = str(p, 'tools');
  if (toolsRaw !== undefined) body['tools'] = toolsRaw === 'all' ? null : listFlag(p, 'tools');
  const budget = intFlag(p, 'call-budget', 1, 100);
  if (budget !== undefined) body['callBudget'] = budget;
  const quota = orNone(str(p, 'daily-quota'), () => intFlag(p, 'daily-quota', 1, 100_000_000));
  if (quota !== undefined) body['dailyQuota'] = quota;
  const def = orNone(str(p, 'default-scope'), (v) => v);
  if (def !== undefined) body['defaultScope'] = def;
  const scopes = listFlag(p, 'scopes');
  if (scopes !== undefined) body['scopes'] = scopes;
  return body;
}

export function commandUsage(): string {
  return Object.values(COMMANDS)
    .map((c) => `  livesearch-bridge admin ${c.usage}`)
    .join('\n');
}

export function lookup(positionals: readonly string[]): { command: Command; rest: string[] } | undefined {
  const [resource, verb, ...rest] = positionals;
  // A command of one word (`setup-code`) takes only flags.
  if (verb === undefined && resource !== undefined && COMMANDS[resource] !== undefined) {
    return { command: COMMANDS[resource] as Command, rest: [] };
  }
  const command = COMMANDS[`${resource} ${verb}`];
  return command === undefined ? undefined : { command, rest };
}
export type { Command };
