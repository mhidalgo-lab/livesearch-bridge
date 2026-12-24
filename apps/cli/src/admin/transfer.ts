// SPDX-License-Identifier: Apache-2.0
// `admin export` and `admin import` (P4-08, ADR-0016): move a `serve` database to a Worker (or another empty database).
// Export works on the local database only. Import is a client of `POST /admin/v1/bootstrap` with `--url`, or writes an
// empty local database with `--local`. No secret is ever an argument value: the transfer key and the bootstrap secret
// come from a file, the environment (the bootstrap secret only) or a hidden prompt.
import { chmodSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { systemClock, webCryptoRandom } from '@livesearch-bridge/core';
import { AdminError, ExportError, exportBundle, importBundle } from '@livesearch-bridge/http-app';
import type { Io } from '../main.ts';
import { bool, checkFlags, type Parsed, str, UsageError } from './args.ts';
import { ApiError, parseServer } from './client.ts';
import { LocalError, openLocal } from './local.ts';
import { plain, printer } from './output.ts';
import type { SecretSource } from './secret-input.ts';

export interface TransferOptions {
  readonly remoteFetch?: typeof fetch;
  readonly secrets: SecretSource;
  /** Writes a new file with mode 0600 and refuses to replace an existing one. */
  readonly writeNew?: (path: string, data: string) => Promise<void>;
  readonly readFile?: (path: string) => string;
  /** Throws when `path` exists or its folder does not (checked before anything is written). */
  readonly assertFree?: (path: string) => void;
  /** Deletes a file written earlier in the same run (best effort). */
  readonly removeFile?: (path: string) => void;
  /** For the file-mode wording; defaults to the running platform. */
  readonly platform?: string;
}

/** True when `path` can be created as a new file: it is absent and its folder exists. */
export function assertFreePath(path: string): void {
  if (existsSync(path)) {
    throw new UsageError(`${plain(path)} already exists. Choose another name or remove it first.`);
  }
  let folder = false;
  try {
    folder = statSync(dirname(path)).isDirectory();
  } catch {
    folder = false;
  }
  if (!folder) throw new UsageError(`The folder of ${plain(path)} does not exist.`);
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Nothing more to do; the caller names the file.
  }
}

/** "mode 0600" is true on Linux and macOS only; Windows has no such modes. */
function modeText(platform: string): string {
  return platform === 'win32'
    ? 'Windows: there is no mode 0600; only the permissions of the folder protect it'
    : 'mode 0600';
}

/** Default writer: `wx` (never overwrite) and mode 0600 from the first byte, so the file is never readable by others. */
export async function writeNewPrivate(path: string, data: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof openFile>>;
  try {
    handle = await openFile(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new UsageError(`${plain(path)} already exists. Choose another name or remove it first.`);
    }
    throw new UsageError(`Cannot write ${plain(path)}.`);
  }
  try {
    await handle.writeFile(data, 'utf8');
  } finally {
    await handle.close();
  }
  // The mode of a new file is subject to the umask only to make it stricter; say it again for platforms that differ.
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows has no such modes.
  }
}

const MAX_BUNDLE_FILE = 1_000_000;

export const EXPORT_USAGE =
  '  livesearch-bridge admin export --out <bundle file> [--key-file <file for the transfer key>]   (local database only)';
export const IMPORT_USAGE =
  '  livesearch-bridge admin import --bundle <file> --key-file <file> (--url <worker url> | --local)';

export const EXPORT_FLAGS = ['out', 'key-file'] as const;
export const IMPORT_FLAGS = ['bundle', 'key-file', 'url', 'bootstrap-secret-file', 'local'] as const;

export async function exportCommand(
  args: Parsed,
  io: Io,
  options: TransferOptions,
  warn: (t: string) => void,
): Promise<number> {
  checkFlags(args, EXPORT_FLAGS);
  if (str(args, 'server') !== undefined || str(args, 'as') !== undefined) {
    throw new UsageError('admin export works on the local database only.');
  }
  const out = str(args, 'out');
  if (out === undefined) throw new UsageError('Give --out <file> for the bundle.');
  const keyFile = str(args, 'key-file');
  if (keyFile !== undefined && keyFile === out) throw new UsageError('--key-file must differ from --out.');
  // The tables are read one after another, not in one snapshot: stop `serve` (or freeze writes) while this runs, or the
  // bundle can mix states of the database. The command says so again in its output.
  const write = options.writeNew ?? writeNewPrivate;
  const platform = options.platform ?? process.platform;
  // Both targets are checked before the database is read or anything is written, so a refusal never leaves one file
  // behind without the other.
  const free = options.assertFree ?? assertFreePath;
  free(out);
  if (keyFile !== undefined) free(keyFile);
  const local = await openLocal(io.env, warn);
  try {
    let result: Awaited<ReturnType<typeof exportBundle>>;
    try {
      result = await exportBundle({ storage: local.storage, ring: local.ring, clock: systemClock });
    } catch (error) {
      if (error instanceof ExportError) throw new LocalError(error.message);
      throw error;
    }
    // Both files are written before anything is reported, and the key file first: a bundle without its key is useless,
    // a key without its bundle is harmless.
    if (keyFile !== undefined) await write(keyFile, `${result.transferKey}\n`);
    try {
      await write(out, `${JSON.stringify(result.bundle)}\n`);
    } catch (error) {
      // A key without its bundle is harmless, but it is also a stray secret: do not leave it behind.
      if (keyFile !== undefined) (options.removeFile ?? removeQuietly)(keyFile);
      throw error;
    }
    await local.storage.appendAudit({
      at: systemClock.now(),
      requestId: crypto.randomUUID(),
      userId: null,
      tokenId: 'local-cli',
      workspaceId: null,
      scopes: [],
      action: 'admin',
      name: 'database.export',
      target: null,
      argNames: ['out', ...(keyFile === undefined ? [] : ['key-file'])],
      upstreamRequests: 0,
      durationMs: 0,
      outcome: 'ok',
      keyFingerprint: null,
    });
    const c = result.counts;
    const summary = {
      bundle: out,
      ...(keyFile === undefined ? {} : { keyFile }),
      counts: c,
    };
    const human = [
      `Exported ${c.users} users, ${c.credentials} credentials, ${c.scopes} scopes, ${c.workspaces} workspaces, ${c.grants} grants, ${c.tokens} device tokens and ${c.identities} sign-in identities.`,
      ...(c.personalScopes > 0
        ? [`Also ${c.personalScopes} personal scopes of members, with their keys.`]
        : []),
      `Bundle:       ${plain(out)} (encrypted; ${modeText(platform)})`,
      ...(keyFile === undefined
        ? []
        : [
            `Transfer key: ${plain(keyFile)} (${modeText(platform)}). Keep it apart from the bundle and delete both after the import.`,
          ]),
      'Stop serve while exporting: the tables are read one after another, not in one snapshot.',
      'The audit log is not exported. Tokens revoked on this server after this export come back as live after an import.',
    ];
    const p = printer(io, bool(args, 'json'));
    p.result(summary, () => human);
    if (keyFile === undefined) {
      // Shown once, on stderr, so that a redirected stdout never holds it next to the bundle.
      io.err(
        'TRANSFER KEY (shown once; without it the bundle cannot be opened; keep it apart from the bundle):',
      );
      io.err(result.transferKey);
    }
    return 0;
  } finally {
    await local.close();
  }
}

async function readSecretFile(read: (p: string) => string, path: string, what: string): Promise<string> {
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new UsageError(`Cannot read the ${what} file ${plain(path)}.`);
  }
  const value = text.replace(/[\r\n]+$/, '').trim();
  if (value === '') throw new UsageError(`The ${what} file ${plain(path)} is empty.`);
  return value;
}

async function ask(source: SecretSource, label: string): Promise<string> {
  const asked = source.prompt(label);
  if (asked === undefined)
    throw new UsageError(`There is no terminal to ask for the ${label.toLowerCase()}.`);
  const value = (await asked).trim();
  if (value === '') throw new UsageError(`The ${label.toLowerCase()} is empty.`);
  return value;
}

export async function importCommand(
  args: Parsed,
  io: Io,
  options: TransferOptions,
  warn: (t: string) => void,
): Promise<number> {
  checkFlags(args, IMPORT_FLAGS);
  if (str(args, 'server') !== undefined || str(args, 'as') !== undefined) {
    throw new UsageError('admin import takes --url (a Worker) or --local, not --server or --as.');
  }
  const url = str(args, 'url');
  const local = bool(args, 'local');
  if ((url === undefined) === !local)
    throw new UsageError('Give exactly one of --url <worker url> or --local.');
  const bundlePath = str(args, 'bundle');
  if (bundlePath === undefined) throw new UsageError('Give --bundle <file>.');
  const read = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  let bundleText: string;
  try {
    bundleText = read(bundlePath);
  } catch {
    throw new UsageError(`Cannot read the bundle ${plain(bundlePath)}.`);
  }
  if (bundleText.length > MAX_BUNDLE_FILE)
    throw new UsageError('The bundle is too large to import (1 MB at most).');
  let bundle: unknown;
  try {
    bundle = JSON.parse(bundleText);
  } catch {
    throw new UsageError('The bundle file is not valid JSON.');
  }
  const keyFile = str(args, 'key-file');
  const transferKey =
    keyFile === undefined
      ? await ask(options.secrets, 'Transfer key')
      : await readSecretFile(read, keyFile, 'transfer key');
  const p = printer(io, bool(args, 'json'));

  if (local) {
    const db = await openLocal(io.env, warn);
    try {
      const result = await importBundle(
        { storage: db.storage, ring: db.ring, clock: systemClock, random: webCryptoRandom },
        bundle,
        transferKey,
      ).catch((error: unknown) => {
        if (error instanceof AdminError) throw new ApiError(error.status, error.code, error.message);
        throw error;
      });
      report(p, result);
      return 0;
    } finally {
      await db.close();
    }
  }

  // Remote: the bootstrap secret of the Worker.
  const secretFile = str(args, 'bootstrap-secret-file');
  const fromEnv = io.env['LB_BOOTSTRAP_SECRET'];
  const secret =
    secretFile !== undefined
      ? await readSecretFile(read, secretFile, 'bootstrap secret')
      : fromEnv !== undefined && fromEnv !== ''
        ? fromEnv
        : await ask(options.secrets, 'Bootstrap secret');
  const base = parseServer(url as string, '--url');
  const fetchImpl = options.remoteFetch ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${base}/admin/v1/bootstrap`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'lb-bootstrap-secret': secret,
        'lb-transfer-key': transferKey,
      },
      body: JSON.stringify({ import: bundle }),
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new ApiError(
      0,
      'LB_UPSTREAM_UNAVAILABLE',
      'Could not reach the server. Check --url and the network.',
    );
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new ApiError(
      response.status,
      'LB_UPSTREAM_ERROR',
      'The server answered with a redirect, which is not followed (the secrets would travel with it). Use the final URL.',
    );
  }
  const text = (await response.text()).slice(0, 65_536);
  let body: unknown;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    throw new ApiError(
      response.status,
      'LB_UPSTREAM_ERROR',
      'The server did not answer with JSON. Is the URL the livesearch-bridge Worker?',
    );
  }
  if (response.status !== 201) {
    const error = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    throw new ApiError(
      response.status,
      typeof error?.code === 'string' ? error.code : 'LB_INTERNAL',
      typeof error?.message === 'string'
        ? error.message.slice(0, 500)
        : `The server answered HTTP ${response.status}.`,
    );
  }
  report(p, body as ImportReport);
  return 0;
}

interface ImportReport {
  readonly imported: Record<string, number>;
  readonly sealedUnder: string;
  readonly writesTurnedOff?: { readonly workspaces: number; readonly scopes: number } | undefined;
}

function report(p: ReturnType<typeof printer>, result: ImportReport): void {
  const c = result.imported;
  p.result(result, () => [
    `Imported ${c['users']} users, ${c['credentials']} credentials, ${c['scopes']} scopes, ${c['workspaces']} workspaces and ${c['grants']} grants.`,
    ...((c['personalScopes'] ?? 0) > 0
      ? [`${c['personalScopes']} personal scopes of members were carried over.`]
      : []),
    ...((c['identities'] ?? 0) > 0
      ? [`${c['identities']} sign-in identities were carried over: people sign in as before.`]
      : []),
    `${c['tokens']} device tokens were carried over and keep working (revoked and expired ones are not moved).`,
    `Credentials are sealed under master key ${plain(String(result.sealedUnder))}.`,
    ...(result.writesTurnedOff === undefined
      ? []
      : [
          `Writes are off on the new host (${result.writesTurnedOff.workspaces} workspaces had a write policy, ${result.writesTurnedOff.scopes} scopes allowed writes). An owner turns them on again: admin scopes update <name> --admin-writes on, and admin workspaces update <name> --write-policy <policy>.`,
        ]),
    'Next: delete the bundle and the transfer key, then remove the bootstrap secret from the Worker (the setup script does it, or: wrangler secret delete LB_BOOTSTRAP_SECRET).',
  ]);
}
