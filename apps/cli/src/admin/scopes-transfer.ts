// SPDX-License-Identifier: Apache-2.0
// `admin scopes export` and `admin scopes import` (P9-06, ADR-0026): move scopes between a YAML configuration file,
// this database and a server. Keys leave only from the local database, only inside a bundle encrypted with a
// passphrase; YAML is written with `${VARIABLE}` references and read like the stdio configuration.
import {
  openWithPassphrase,
  sealWithPassphrase,
  TRANSFER_FORMAT,
  TransferError,
} from '@livesearch-bridge/auth';
import { systemClock } from '@livesearch-bridge/core';
import { exportScopes, SCOPES_FORMAT, type ScopesDocument } from '@livesearch-bridge/http-app';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { parseConfigFile } from '../config.ts';
import { bool, listFlag, type Parsed, str, UsageError } from './args.ts';
import { call } from './client.ts';
import type { Ctx } from './commands.ts';
import { LocalError } from './local.ts';
import { plain } from './output.ts';
import { deriveKeyFrom, passphrase } from './passphrase.ts';
import { assertFreePath, writeNewPrivate } from './transfer.ts';

const MAX_FILE = 1_000_000;

const passphraseFrom = (p: Parsed, ctx: Ctx) => ({
  file: str(p, 'passphrase-file'),
  envName: str(p, 'passphrase-env'),
  env: ctx.io.env,
  secrets: ctx.secrets,
  readFile: ctx.readFile,
  warn: (text: string) => ctx.io.err(text),
});

// ---- export ----------------------------------------------------------------------------------------------------

async function exportScopesCommand(p: Parsed, ctx: Ctx): Promise<undefined> {
  const out = str(p, 'out');
  if (out === undefined) throw new UsageError('Give --out <file>.');
  const format = str(p, 'format') ?? 'json';
  if (format !== 'json' && format !== 'yaml') throw new UsageError('--format takes json or yaml.');
  const withKeys =
    bool(p, 'with-keys') || str(p, 'passphrase-file') !== undefined || str(p, 'passphrase-env') !== undefined;
  const adminKeys = bool(p, 'with-admin-keys');
  const names = listFlag(p, 'scopes');
  if (withKeys && format === 'yaml') {
    throw new UsageError('A YAML file never holds a key. Use --format json for an encrypted bundle.');
  }
  // Checked before anything is read, and the writer never replaces a file.
  assertFreePath(out);

  let document: ScopesDocument;
  let text: string;
  if (withKeys) {
    const { local, operator } = ctx;
    if (local === undefined || operator === undefined) {
      throw new UsageError(
        'A server never hands out keys. Export them where the database is (no --server), or export without keys.',
      );
    }
    if (operator.role !== 'owner') throw new LocalError('Only an owner exports keys.');
    const words = await passphrase(passphraseFrom(p, ctx), true);
    document = await exportScopes(local.storage, {
      ring: local.ring,
      adminKeys,
      ...(names === undefined ? {} : { names }),
    });
    const bundle = await sealWithPassphrase(JSON.stringify(document), deriveKeyFrom(words));
    // The audit row goes first: a bundle that was not recorded is never written.
    await local.storage.appendAudit({
      at: systemClock.now(),
      requestId: crypto.randomUUID(),
      userId: operator.id,
      tokenId: 'local-cli',
      workspaceId: null,
      scopes: [],
      action: 'admin',
      name: 'config.export-keys',
      target: null,
      argNames: adminKeys ? ['with-admin-keys'] : [],
      upstreamRequests: 0,
      durationMs: 0,
      outcome: 'ok',
      keyFingerprint: null,
    });
    text = `${JSON.stringify(bundle)}\n`;
  } else {
    document = (await call(
      ctx.client,
      'POST',
      '/config/export',
      names === undefined ? {} : { scopes: names },
    )) as ScopesDocument;
    text = format === 'yaml' ? toYaml(document, adminKeys) : `${JSON.stringify(document, null, 2)}\n`;
  }
  await writeNewPrivate(out, text);

  const supply = withKeys
    ? document.credentials.filter((c) => c.kind === 'admin-key-pair' && !adminKeys)
    : document.credentials.filter((c) => c.kind === 'storefront-key' || adminKeys);
  const omittedAdmin = adminKeys
    ? []
    : document.credentials.filter((c) => c.kind === 'admin-key-pair').map((c) => c.name);
  ctx.out.result(
    {
      file: out,
      scopes: document.scopes.map((s) => s.name),
      encrypted: withKeys,
      credentialsToSupply: supply.map((c) => c.name),
    },
    () => [
      `Exported ${document.scopes.length} scopes to ${plain(out)}${withKeys ? ', encrypted with the passphrase, keys included' : ', without any key'}.`,
      ...(supply.length === 0
        ? []
        : [
            `Supply these credentials on the other side: ${supply.map((c) => `${plain(c.name)} (${c.kind})`).join(', ')}.`,
          ]),
      ...(omittedAdmin.length === 0
        ? []
        : [
            `Admin key pairs are privileged and were left out (--with-admin-keys includes them): ${omittedAdmin.map(plain).join(', ')}.`,
          ]),
    ],
  );
  return undefined;
}

/** A variable name of our own prefix-free kind: `LB_*` names are reserved for the settings of the bridge. */
function variables(prefix: string, names: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const name of names) {
    const base = `${prefix}_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`.slice(0, 60);
    let candidate = base;
    for (let i = 2; taken.has(candidate); i++) candidate = `${base}_${i}`;
    taken.add(candidate);
    out.set(name, candidate);
  }
  return out;
}

/** The stdio configuration file of the document. Every key is a `${VARIABLE}` reference. */
export function toYaml(document: ScopesDocument, adminKeys: boolean): string {
  const of = (kind: string) => document.credentials.filter((c) => c.kind === kind).map((c) => c.name);
  const keys = variables('LIVESEARCH_KEY', of('storefront-key'));
  const admin = variables('LIVESEARCH_ADMIN_KEY', of('admin-key-pair'));
  const gateways = new Map(
    document.credentials.flatMap((c) => (c.kind === 'admin-key-pair' ? [[c.name, c.gateway]] : [])),
  );
  const scopes: Record<string, unknown> = {};
  const used = new Set<string>();
  const files = new Set<string>();
  for (const s of document.scopes) {
    const { storefront, ...config } = s.config;
    const entry: Record<string, unknown> = {
      ...config,
      ...(storefront === undefined
        ? {}
        : {
            storefrontUrl: storefront.url,
            storefrontProductPath: storefront.productPath,
            storefrontSearchPath: storefront.searchPath,
            storefrontCategoryPath: storefront.categoryPath,
          }),
    };
    if (s.credential !== null) {
      const name = keys.get(s.credential) as string;
      used.add(name);
      entry['apiKey'] = `\${${name}}`;
    }
    if (s.adminCredential !== null && adminKeys) {
      const name = admin.get(s.adminCredential) as string;
      used.add(name);
      const file = `./${s.adminCredential}.private-key.pem`;
      files.add(file);
      // "Allow writes" is never written: whoever wants writes turns them on there.
      entry['admin'] = {
        apiKey: `\${${name}}`,
        privateKeyFile: file,
        gateway: gateways.get(s.adminCredential),
      };
    }
    scopes[s.name] = entry;
  }
  const head = [
    '# Exported by livesearch-bridge. It holds no key: set these variables where the server starts.',
    ...[...used].sort().map((v) => `#   ${v}`),
    ...(files.size === 0
      ? []
      : ['# and put these private key files in place:', ...[...files].map((f) => `#   ${f}`)]),
    '',
  ];
  return `${head.join('\n')}\n${stringifyYaml({ scopes, defaultScope: document.scopes[0]?.name })}`;
}

// ---- import ----------------------------------------------------------------------------------------------------

/** The document of a stdio configuration file, with the keys its references name, read now from the environment. */
export function fromYaml(
  text: string,
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly adminKeys: boolean; readonly warn: (t: string) => void },
): { readonly document: ScopesDocument; readonly ignored: readonly string[] } {
  const parsed = parseConfigFile(text, env, { warn: options.warn });
  const credentials: ScopesDocument['credentials'] = [];
  const byKey = new Map<string, string>();
  const add = (
    base: string,
    identity: string,
    entry: (name: string) => ScopesDocument['credentials'][number],
  ) => {
    const found = byKey.get(identity);
    if (found !== undefined) return found;
    const names = new Set(credentials.map((c) => c.name));
    let name = base;
    for (let i = 2; names.has(name); i++) name = `${base.slice(0, 28)}-${i}`;
    byKey.set(identity, name);
    credentials.push(entry(name));
    return name;
  };
  const scopes = parsed.scopes.map((scope): ScopesDocument['scopes'][number] => {
    const raw = scope as unknown as Record<string, unknown>;
    const { name: _n, credentialId: _c, apiKey: _k, admin: _a, ...config } = raw;
    const base = { name: scope.name, config: config as ScopesDocument['scopes'][number]['config'] };
    if (scope.api === 'optimizer') return { ...base, credential: null, adminCredential: null };
    const key = scope.apiKey?.reveal();
    const credential =
      key === undefined
        ? null
        : add(scope.name, `key\n${key}`, (name) => ({ name, kind: 'storefront-key', key }));
    const pair = scope.admin;
    const adminCredential =
      pair === undefined
        ? null
        : add(
            `${scope.name.slice(0, 26)}-admin`,
            `admin\n${pair.gateway}\n${pair.apiKey.reveal()}\n${pair.privateKey.reveal()}`,
            (name) => ({
              name,
              kind: 'admin-key-pair',
              gateway: pair.gateway,
              // Privileged: the keys are sent only when they were asked for.
              ...(options.adminKeys
                ? { apiKey: pair.apiKey.reveal(), privateKey: pair.privateKey.reveal() }
                : {}),
            }),
          );
    return {
      ...base,
      credential,
      adminCredential,
      ...(pair?.writes === true ? { adminWrites: true } : {}),
    };
  });
  // What a configuration file holds besides scopes belongs to a workspace on a server, not to a scope.
  const root = parseYaml(text, { maxAliasCount: 0 }) as Record<string, unknown>;
  const ignored = ['tools', 'groups', 'callBudget', 'defaultScope'].filter((k) => root[k] !== undefined);
  return { document: { format: SCOPES_FORMAT, version: 1, scopes, credentials }, ignored };
}

function withoutAdminKeys(document: ScopesDocument): ScopesDocument {
  return {
    ...document,
    credentials: document.credentials.map((c) =>
      c.kind === 'admin-key-pair' ? { name: c.name, kind: c.kind, gateway: c.gateway } : c,
    ),
  };
}

interface ImportAnswer {
  readonly scopes: { readonly created: string[]; readonly replaced: string[] };
  readonly credentials: {
    readonly created: string[];
    readonly replaced: string[];
    readonly reused: string[];
  };
  readonly adminSkipped: string[];
  readonly adminDetached: string[];
  readonly writesTurnedOff: string[];
}

async function importScopesCommand(p: Parsed, ctx: Ctx): Promise<undefined> {
  const path = str(p, 'in');
  if (path === undefined) throw new UsageError('Give --in <file>.');
  const adminKeys = bool(p, 'with-admin-keys');
  let text: string;
  try {
    text = ctx.readFile(path);
  } catch {
    throw new UsageError(`Cannot read ${plain(path)}.`);
  }
  if (text.length > MAX_FILE) throw new UsageError('The file is too large to import (1 MB at most).');

  let json: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      json = value as Record<string, unknown>;
    }
  } catch {
    // Not JSON: a YAML configuration file.
  }

  // A passphrase says "this file is encrypted": a plain one in its place was not made by whoever holds the passphrase.
  if (
    json?.['format'] !== TRANSFER_FORMAT &&
    (str(p, 'passphrase-file') !== undefined || str(p, 'passphrase-env') !== undefined)
  ) {
    throw new UsageError('This file is not encrypted, but a passphrase was given. Nothing was imported.');
  }

  let document: ScopesDocument;
  const notes: string[] = [];
  if (json?.['format'] === TRANSFER_FORMAT) {
    if (json['version'] === 1) {
      throw new UsageError('This is the bundle of a whole database. Import it with: admin import.');
    }
    const words = await passphrase(passphraseFrom(p, ctx), false);
    try {
      document = JSON.parse(await openWithPassphrase(json, deriveKeyFrom(words))) as ScopesDocument;
    } catch (error) {
      if (error instanceof TransferError) throw new LocalError(error.message);
      throw error;
    }
  } else if (json?.['format'] === SCOPES_FORMAT) {
    document = json as unknown as ScopesDocument;
  } else {
    let read: ReturnType<typeof fromYaml>;
    try {
      read = fromYaml(text, ctx.io.env, { adminKeys, warn: (t) => ctx.io.err(t) });
    } catch (error) {
      // The loader's own sentences name settings, never values.
      throw new LocalError(error instanceof Error ? error.message : 'The file cannot be read.');
    }
    document = read.document;
    notes.push(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the text names the reference syntax of the file.
      'Each ${VARIABLE} was read from this environment now and is stored sealed on the server; changing the variable later changes nothing there.',
    );
    if (read.ignored.length > 0) {
      notes.push(`Not imported (they belong to a workspace): ${read.ignored.join(', ')}.`);
    }
  }
  if (!adminKeys && Array.isArray(document.credentials)) document = withoutAdminKeys(document);

  const result = (await call(ctx.client, 'POST', '/config/import', {
    document,
    replace: bool(p, 'replace'),
    withAdminKeys: adminKeys,
  })) as ImportAnswer;
  const listed = (label: string, names: readonly string[]): string[] =>
    names.length === 0 ? [] : [`${label}: ${names.map(plain).join(', ')}.`];
  ctx.out.result(result, () => [
    `Imported ${result.scopes.created.length} new and ${result.scopes.replaced.length} replaced scopes.`,
    ...listed('Credentials created', result.credentials.created),
    ...listed('Credentials replaced', result.credentials.replaced),
    ...listed('Credentials already here and used as they are', result.credentials.reused),
    ...listed('Admin key pair not attached (privileged; --with-admin-keys attaches it)', result.adminSkipped),
    ...listed('Admin key pair detached because the configuration changed', result.adminDetached),
    ...listed('Writes turned off; an owner turns them on again', result.writesTurnedOff),
    ...notes,
    'Attach the scopes to a workspace: livesearch-bridge admin workspaces set-scopes <workspace> --scopes <names>.',
  ]);
  return undefined;
}

export const SCOPE_TRANSFER_COMMANDS = {
  'scopes export': {
    flags: ['out', 'format', 'scopes', 'with-keys', 'with-admin-keys', 'passphrase-file', 'passphrase-env'],
    usage:
      'scopes export --out <file> [--format json|yaml] [--scopes a,b] [--with-keys] [--with-admin-keys] [--passphrase-file <f> | --passphrase-env <NAME>]',
    run: exportScopesCommand,
  },
  'scopes import': {
    flags: ['in', 'replace', 'with-admin-keys', 'passphrase-file', 'passphrase-env'],
    usage:
      'scopes import --in <bundle, document or YAML file> [--replace] [--with-admin-keys] [--passphrase-file <f> | --passphrase-env <NAME>]',
    run: importScopesCommand,
  },
};
