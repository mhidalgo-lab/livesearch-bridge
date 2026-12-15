// SPDX-License-Identifier: Apache-2.0
// pnpm cf:setup — creates (or reuses) the D1 database, sets the secrets, deploys the Worker, creates the first owner and
// closes the bootstrap door again (ADR-0016, P4-05). Run it again at any time: it finds what exists, never replaces the
// master key, skips the bootstrap on a server that already has an owner, and deploys the current code.
//
// It talks to Cloudflare only through the wrangler of this repository, started with the current Node binary and no shell
// (so the same command works on Windows, macOS and Linux), and to the deployed Worker over HTTPS for the one bootstrap
// call. Secrets travel through a 0600 file in a private temporary directory (deleted afterwards), never through an
// argument, and are removed from any wrangler output before it is shown.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const WORKER_DIR = join(ROOT, 'apps', 'worker');
export const TEMPLATE_PATH = join(WORKER_DIR, 'wrangler.jsonc');
export const LOCAL_CONFIG_PATH = join(WORKER_DIR, 'wrangler.local.jsonc');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MASTER_KEY = 'LB_MASTER_KEY';
const BOOTSTRAP_SECRET = 'LB_BOOTSTRAP_SECRET';

export class SetupError extends Error {
  override readonly name = 'SetupError';
}

// ---- running wrangler ----------------------------------------------------------------------------------------------

export interface WranglerResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
export type WranglerRunner = (
  args: readonly string[],
  options?: { readonly input?: string },
) => Promise<WranglerResult>;

/** The script wrangler runs (`bin/wrangler.js`), started by Node itself: no `.cmd` shim, no shell. */
export function wranglerEntry(workerDir: string = WORKER_DIR): string {
  const entry = join(workerDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(entry)) throw new SetupError('wrangler is not installed. Run: pnpm install');
  return entry;
}

export function nodeWrangler(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string = WORKER_DIR,
): WranglerRunner {
  const entry = wranglerEntry(cwd);
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args], {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (d: string) => {
        stdout += d;
      });
      child.stderr.setEncoding('utf8').on('data', (d: string) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.input ?? '');
    });
}

// ---- configuration -------------------------------------------------------------------------------------------------

/** Removes comments and trailing commas from JSONC, leaving strings alone. */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    const next = text[i + 1];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

export interface LocalConfigInput {
  readonly template: string;
  readonly workerName: string;
  readonly databaseName: string;
  readonly databaseId: string;
  readonly plan: 'free' | 'paid';
}

/**
 * The deploy configuration of one account: the committed template with this account's Worker name, database name and id
 * and plan. Everything else (bindings, triggers, migrations added later) comes from the template unchanged.
 */
export function localConfig(input: LocalConfigInput): string {
  const config = JSON.parse(stripJsonc(input.template)) as Record<string, unknown>;
  const databases = config['d1_databases'];
  if (!Array.isArray(databases) || databases.length === 0) {
    throw new SetupError('wrangler.jsonc has no d1_databases binding.');
  }
  const db = databases.find((d) => (d as { binding?: string }).binding === 'DB') as
    | Record<string, unknown>
    | undefined;
  if (db === undefined) throw new SetupError('wrangler.jsonc has no D1 binding named DB.');
  db['database_name'] = input.databaseName;
  db['database_id'] = input.databaseId;
  config['name'] = input.workerName;
  config['vars'] = {
    ...((config['vars'] as Record<string, unknown> | undefined) ?? {}),
    LB_PLAN: input.plan,
  };
  return `// Generated by pnpm cf:setup for one Cloudflare account. Gitignored: never commit it. Edit wrangler.jsonc instead.\n${JSON.stringify(config, null, 2)}\n`;
}

// ---- options -------------------------------------------------------------------------------------------------------

export interface SetupOptions {
  readonly workerName: string;
  readonly databaseName: string;
  readonly plan: 'free' | 'paid';
  readonly dryRun: boolean;
  /** Attempt the bootstrap even when the Worker has no bootstrap secret listed (see the guide). */
  readonly forceBootstrap: boolean;
  readonly ownerName: string | undefined;
  readonly ownerEmail: string | undefined;
  readonly workspace: string;
  /** The public URL, when it is not the workers.dev one wrangler prints. */
  readonly url: string | undefined;
  readonly accountId: string | undefined;
  readonly saveMasterKey: string | undefined;
  readonly showMasterKey: boolean;
  readonly tokensFile: string | undefined;
  /** Deploy an empty Worker with a bootstrap secret for `admin import`, and stop there. */
  readonly forImport: boolean;
  /** Where `--for-import` writes the bootstrap secret (a new 0600 file). */
  readonly bootstrapSecretFile: string | undefined;
}

export const USAGE = `pnpm cf:setup [options]

Creates the D1 database, sets the secrets, deploys the Worker, creates the first owner and removes the bootstrap secret.
Safe to run again: it deploys the current code and skips what is already done. Needs a logged-in wrangler
(npx wrangler login) or CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment.

Options:
  --worker-name <name>      Worker name (default livesearch-bridge)
  --database-name <name>    D1 database name (default: the Worker name)
  --plan free|paid          Plan preset of the Worker (default free)
  --owner-name <name>       First owner (asked for on a terminal; default Owner)
  --owner-email <email>     First owner's email (optional)
  --workspace <name>        First workspace (default default)
  --url <https://...>       Public URL when it is not the workers.dev one (custom domain)
  --account-id <id>         Cloudflare account, when your login has several
  --save-master-key <file>  Also write the generated master key to this new file (mode 0600)
  --show-master-key         Print the generated master key once, on stderr
  --tokens-file <file>      Also write the two tokens to this new file (mode 0600)
  --for-import              Deploy an empty Worker for \`livesearch-bridge admin import\` (moving a serve database):
                            no owner is created and the bootstrap secret is kept until you run this again
  --bootstrap-secret-file <file>  With --for-import: write the bootstrap secret to this new file (mode 0600)
  --bootstrap               Try to create the first owner even though no bootstrap secret is set
  --dry-run                 Read-only: check the login, look for the database and the Worker, print the plan
  --help

The master key is generated only when the Worker has none. It cannot be read back from Cloudflare: if you lose it, the
stored storefront keys cannot be opened. Keep a copy (--save-master-key or --show-master-key) in a password manager.`;

export function parseOptions(argv: readonly string[]): SetupOptions | 'help' {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        'worker-name': { type: 'string' },
        'database-name': { type: 'string' },
        plan: { type: 'string' },
        'owner-name': { type: 'string' },
        'owner-email': { type: 'string' },
        workspace: { type: 'string' },
        url: { type: 'string' },
        'account-id': { type: 'string' },
        'save-master-key': { type: 'string' },
        'show-master-key': { type: 'boolean' },
        'tokens-file': { type: 'string' },
        bootstrap: { type: 'boolean' },
        'for-import': { type: 'boolean' },
        'bootstrap-secret-file': { type: 'string' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw new SetupError(
      `${error instanceof Error ? (error.message.split('. ')[0] ?? 'Bad arguments') : 'Bad arguments'}. Run: pnpm cf:setup --help`,
    );
  }
  const v = parsed.values;
  if (v['help'] === true) return 'help';
  const s = (name: string): string | undefined =>
    typeof v[name] === 'string' ? (v[name] as string) : undefined;
  const workerName = s('worker-name') ?? 'livesearch-bridge';
  const databaseName = s('database-name') ?? workerName;
  for (const [flag, value] of [
    ['--worker-name', workerName],
    ['--database-name', databaseName],
  ] as const) {
    if (!NAME_RE.test(value))
      throw new SetupError(`${flag} must be lowercase letters, digits and hyphens (63 at most).`);
  }
  const plan = s('plan') ?? 'free';
  if (plan !== 'free' && plan !== 'paid') throw new SetupError('--plan must be free or paid.');
  const workspace = s('workspace') ?? 'default';
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(workspace)) {
    throw new SetupError(
      '--workspace must be lowercase letters, digits, - or _, starting with a letter (32 at most).',
    );
  }
  const url = s('url');
  if (url !== undefined) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new SetupError('--url must be a URL such as https://livesearch.example.com');
    }
    if (
      parsedUrl.protocol !== 'https:' ||
      parsedUrl.username !== '' ||
      parsedUrl.search !== '' ||
      parsedUrl.hash !== ''
    ) {
      throw new SetupError('--url must be an https URL without credentials, query or fragment.');
    }
  }
  const saveMasterKey = s('save-master-key');
  const tokensFile = s('tokens-file');
  if (saveMasterKey !== undefined && saveMasterKey === tokensFile) {
    throw new SetupError('--save-master-key and --tokens-file must be different files.');
  }
  const forImport = v['for-import'] === true;
  const bootstrapSecretFile = s('bootstrap-secret-file');
  if (forImport && bootstrapSecretFile === undefined) {
    throw new SetupError(
      '--for-import needs --bootstrap-secret-file <file> to keep the bootstrap secret for the import.',
    );
  }
  if (!forImport && bootstrapSecretFile !== undefined) {
    throw new SetupError('--bootstrap-secret-file applies to --for-import only.');
  }
  return {
    forImport,
    bootstrapSecretFile,
    workerName,
    databaseName,
    plan,
    dryRun: v['dry-run'] === true,
    forceBootstrap: v['bootstrap'] === true,
    ownerName: s('owner-name'),
    ownerEmail: s('owner-email'),
    workspace,
    url: url === undefined ? undefined : new URL(url).origin,
    accountId: s('account-id'),
    saveMasterKey,
    showMasterKey: v['show-master-key'] === true,
    tokensFile,
  };
}

// ---- the run ---------------------------------------------------------------------------------------------------------

export interface SetupDeps {
  readonly wrangler: WranglerRunner;
  readonly fetch: typeof fetch;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Asks on a terminal; undefined when there is none. */
  readonly prompt?: ((label: string, fallback: string) => Promise<string>) | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readTemplate: () => string;
  readonly writeLocalConfig: (text: string) => void;
  /** A new file, mode 0600, never replacing one. */
  readonly writeNewPrivate: (path: string, text: string) => void;
  /** A private temporary file for secrets; `remove` deletes it (always called). */
  readonly tempSecretsFile: (json: string) => { readonly path: string; remove(): void };
  readonly randomBase64: (bytes: number) => string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly localConfigPath: string;
}

interface Account {
  readonly id: string;
  readonly name: string;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // wrangler may print a line before the JSON; take the first line that starts one.
    const at = text.search(/^[[{]/m);
    if (at < 0) return undefined;
    try {
      return JSON.parse(text.slice(at));
    } catch {
      return undefined;
    }
  }
}

const WORKERS_DEV = /https:\/\/[a-z0-9][a-z0-9.-]*\.workers\.dev/i;

/** Removes every secret value from text that is about to be shown. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join('[removed]');
  return out;
}

export interface SetupResult {
  readonly code: number;
  readonly url?: string;
  readonly bootstrapped?: boolean;
}

export async function runSetup(options: SetupOptions, deps: SetupDeps): Promise<SetupResult> {
  const secrets: string[] = [];
  const say = (line: string): void => deps.out(redact(line, secrets));
  const warn = (line: string): void => deps.err(redact(line, secrets));
  const fail = (message: string, result?: WranglerResult): never => {
    const detail =
      result === undefined
        ? ''
        : `\n${redact(`${result.stderr}\n${result.stdout}`, secrets).trim().split('\n').slice(-12).join('\n')}`;
    throw new SetupError(`${message}${detail}`);
  };
  const wr = (args: readonly string[], input?: string): Promise<WranglerResult> =>
    deps.wrangler(args, input === undefined ? {} : { input });
  const config = ['--config', deps.localConfigPath] as const;
  // Secret commands need the Worker's name only, so they work before (and without) the generated file.
  const byName = ['--name', options.workerName] as const;

  // 1. login
  const who = await wr(['whoami', '--json']);
  const whoami = parseJson(who.stdout) as { loggedIn?: boolean; accounts?: Account[] } | undefined;
  if (who.code !== 0 || whoami?.loggedIn !== true) {
    fail(
      'Not logged in to Cloudflare. Run: npx wrangler login   (or set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID)',
    );
  }
  const accounts = whoami?.accounts ?? [];
  if (
    accounts.length > 1 &&
    deps.env['CLOUDFLARE_ACCOUNT_ID'] === undefined &&
    options.accountId === undefined
  ) {
    fail(
      `Your login has ${accounts.length} accounts. Say which one with --account-id <id> or CLOUDFLARE_ACCOUNT_ID: ${accounts
        .map((a) => `${a.name} (${a.id})`)
        .join(', ')}`,
    );
  }
  say(`Logged in${accounts.length === 1 ? ` (account ${accounts[0]?.name ?? ''})` : ''}.`);

  // 2. the D1 database, found by name
  const findDatabase = async (): Promise<string | undefined> => {
    const listed = await wr(['d1', 'list', '--json']);
    const rows = parseJson(listed.stdout);
    if (listed.code !== 0 || !Array.isArray(rows)) return fail('Could not list D1 databases.', listed);
    const row = rows.find((r) => (r as { name?: string }).name === options.databaseName) as
      | { uuid?: string }
      | undefined;
    return typeof row?.uuid === 'string' ? row.uuid : undefined;
  };
  let databaseId = await findDatabase();
  if (databaseId !== undefined) {
    say(`D1 database "${options.databaseName}" exists; reusing it.`);
  } else if (options.dryRun) {
    say(`Would create the D1 database "${options.databaseName}".`);
    databaseId = '00000000-0000-0000-0000-000000000000';
  } else {
    say(`Creating the D1 database "${options.databaseName}"...`);
    const created = await wr(['d1', 'create', options.databaseName]);
    if (created.code !== 0) fail('Could not create the D1 database.', created);
    databaseId = await findDatabase();
    if (databaseId === undefined) fail('The D1 database was created but cannot be found. Run again.');
  }

  // 3. the generated deploy configuration (gitignored; the committed file keeps no account ids)
  const configText = localConfig({
    template: deps.readTemplate(),
    workerName: options.workerName,
    databaseName: options.databaseName,
    databaseId: databaseId as string,
    plan: options.plan,
  });
  if (options.dryRun) say('Would write apps/worker/wrangler.local.jsonc (gitignored).');
  else {
    deps.writeLocalConfig(configText);
    say('Wrote apps/worker/wrangler.local.jsonc (gitignored; holds your database id).');
  }

  // 4. what the Worker already has. Only a clear "no such Worker" counts as new: anything else stops the run, because
  // deciding wrongly here could replace a master key.
  let workerExists = false;
  let present = new Set<string>();
  const listed = await wr(['secret', 'list', ...byName, '--format', 'json']);
  const names = parseJson(listed.stdout);
  if (listed.code === 0 && Array.isArray(names)) {
    workerExists = true;
    present = new Set(names.map((n) => String((n as { name?: unknown }).name)));
  } else if (
    !/doesn't seem to be a Worker|could not find|10007|not found/i.test(`${listed.stderr}${listed.stdout}`)
  ) {
    fail("Could not read the Worker's secrets, so nothing was changed.", listed);
  }
  say(
    workerExists
      ? `Worker "${options.workerName}" exists; it will be updated.`
      : `Worker "${options.workerName}" is new.`,
  );

  // 5. secrets to set: a master key only when there is none; a bootstrap secret only while an owner may be missing
  const hasMasterKey = present.has(MASTER_KEY);
  const hadBootstrapSecret = present.has(BOOTSTRAP_SECRET);
  // A Worker without a master key never booted, so it has no owner either.
  const needBootstrap = !workerExists || !hasMasterKey || hadBootstrapSecret || options.forceBootstrap;
  const toSet: Record<string, string> = {};
  let masterKey: string | undefined;
  if (!hasMasterKey) {
    masterKey = deps.randomBase64(32);
    secrets.push(masterKey);
    toSet[MASTER_KEY] = masterKey;
  } else {
    say(`${MASTER_KEY} is already set; it is never replaced.`);
  }
  let bootstrapSecret: string | undefined;
  if (needBootstrap) {
    bootstrapSecret = deps.randomBase64(48).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    secrets.push(bootstrapSecret);
    toSet[BOOTSTRAP_SECRET] = bootstrapSecret;
  } else {
    say(
      'No bootstrap secret is set on the Worker: the first owner already exists, so the bootstrap is skipped.',
    );
  }

  if (options.forImport && !needBootstrap) {
    fail(
      `Worker "${options.workerName}" already has an owner, and an import needs an empty one. Use another --worker-name (and --database-name).`,
    );
  }
  const ask = needBootstrap && !options.forImport && !options.dryRun ? deps.prompt : undefined;
  const owner = {
    name: options.ownerName ?? (ask ? await ask('Owner name', 'Owner') : 'Owner'),
    email: options.ownerEmail ?? (ask ? await ask('Owner email (optional)', '') : ''),
  };
  // A generated master key cannot be read back from Cloudflare, so the copy has to be decided now.
  let saveMasterKey = options.saveMasterKey;
  let showMasterKey = options.showMasterKey;
  if (
    masterKey !== undefined &&
    saveMasterKey === undefined &&
    !showMasterKey &&
    deps.prompt &&
    !options.dryRun
  ) {
    const answer = await deps.prompt(
      'Keep a copy of the new master key? A file name saves it there (mode 0600), - shows it once, empty keeps none',
      '',
    );
    if (answer === '-') showMasterKey = true;
    else if (answer !== '') saveMasterKey = answer;
  }

  if (options.dryRun) {
    say('');
    say('Dry run. Nothing was created, set or deployed. A real run would:');
    if (masterKey !== undefined) say(`  - generate a master key and set ${MASTER_KEY}`);
    if (bootstrapSecret !== undefined)
      say(
        `  - set ${BOOTSTRAP_SECRET}, deploy, create the owner "${owner.name}", then delete ${BOOTSTRAP_SECRET}`,
      );
    else say('  - deploy the current code');
    return { code: 0 };
  }

  // Keep the master key where the user asked, before it is used.
  if (masterKey !== undefined && saveMasterKey !== undefined) {
    deps.writeNewPrivate(saveMasterKey, `${masterKey}\n`);
    say(`Master key saved to ${saveMasterKey} (mode 0600). Move it into a password manager.`);
  }

  if (options.forImport && bootstrapSecret !== undefined && options.bootstrapSecretFile !== undefined) {
    deps.writeNewPrivate(options.bootstrapSecretFile, `${bootstrapSecret}\n`);
    say(`Bootstrap secret saved to ${options.bootstrapSecretFile} (mode 0600).`);
  }

  // 6. deploy, with the secrets in the same version (no half-configured Worker is ever served)
  say('Deploying...');
  const args = ['deploy', ...config];
  const file = Object.keys(toSet).length === 0 ? undefined : deps.tempSecretsFile(JSON.stringify(toSet));
  let deployed: WranglerResult;
  try {
    deployed = await wr(file === undefined ? args : [...args, '--secrets-file', file.path]);
  } finally {
    file?.remove();
  }
  if (deployed.code !== 0) fail('The deploy failed.', deployed);
  const url = options.url ?? WORKERS_DEV.exec(`${deployed.stdout}\n${deployed.stderr}`)?.[0];
  if (url === undefined) {
    fail(
      "Deployed, but the Worker URL was not in wrangler's output. Run again with --url https://<your worker url>.",
    );
  }
  const base = url as string;
  say(`Deployed: ${base}`);

  if (masterKey !== undefined && saveMasterKey === undefined) {
    warn('');
    if (showMasterKey) {
      warn(
        'MASTER KEY (shown once; keep it in a password manager; losing it means losing the stored storefront keys):',
      );
      deps.err(masterKey);
    } else {
      warn(
        `A master key was generated and set as the Worker secret ${MASTER_KEY}. No copy was kept and Cloudflare cannot show it again: if the secret is lost or deleted, the stored storefront keys cannot be opened and must be entered again.`,
      );
    }
  }

  // `--for-import`: leave the Worker empty, with the bootstrap secret for `admin import`.
  if (options.forImport) {
    say('');
    say('The Worker is deployed and empty. Next, from the machine that runs serve:');
    say(
      `  livesearch-bridge admin import --url ${base} --bundle <bundle> --key-file <transfer key file> --bootstrap-secret-file ${options.bootstrapSecretFile}`,
    );
    say(
      `Then run pnpm cf:setup${options.workerName === 'livesearch-bridge' ? '' : ` --worker-name ${options.workerName}`} again: it removes the bootstrap secret and updates the Worker.`,
    );
    return { code: 0, url: base, bootstrapped: false };
  }

  // 7. bootstrap
  let tokens: { admin: string; mcp: string } | undefined;
  let bootstrapped = false;
  if (bootstrapSecret !== undefined) {
    const result = await bootstrap(deps, base, bootstrapSecret, {
      name: owner.name === '' ? 'Owner' : owner.name,
      ...(owner.email === '' ? {} : { email: owner.email }),
      workspace: options.workspace,
    });
    if (result.kind === 'created') {
      bootstrapped = true;
      tokens = { admin: result.adminToken, mcp: result.mcpToken };
      secrets.push(result.adminToken, result.mcpToken);
    } else if (result.kind === 'initialised') {
      say('The server already has an owner; nothing to bootstrap.');
    } else {
      fail(result.message);
    }
  }

  // 8. close the door: delete the bootstrap secret (a new version without it)
  let code = 0;
  if (bootstrapSecret !== undefined) {
    const removed = await wr(['secret', 'delete', BOOTSTRAP_SECRET, ...byName], 'y\n');
    if (removed.code === 0) say(`Removed ${BOOTSTRAP_SECRET}: the bootstrap endpoint no longer exists.`);
    else {
      code = 1;
      warn(
        `Could not remove ${BOOTSTRAP_SECRET}. The endpoint only answers 409 now, but remove the secret: npx wrangler secret delete ${BOOTSTRAP_SECRET} --name ${options.workerName}`,
      );
    }
  }

  // 9. report
  if (tokens !== undefined) {
    if (options.tokensFile !== undefined) {
      deps.writeNewPrivate(options.tokensFile, `ADMIN=${tokens.admin}\nMCP=${tokens.mcp}\n`);
      say(`Tokens also written to ${options.tokensFile} (mode 0600).`);
    }
    say('');
    say('Two device tokens for the owner. Each is shown once; store both now, they cannot be read again.');
    say('');
    say(
      'ADMIN token (the admin API and `livesearch-bridge admin --server`; set it as LB_ADMIN_TOKEN; never in an agent configuration):',
    );
    deps.out(tokens.admin);
    say('');
    say('MCP token (for the agent configuration of this owner):');
    deps.out(tokens.mcp);
  }
  say('');
  say('Connect an agent (the workspace is served at /mcp/<workspace>):');
  // The snippet holds the mcp token, which is shown once on purpose, so it bypasses the redaction.
  for (const line of connectSnippet(base, options.workspace, tokens?.mcp ?? '<your mcp token>'))
    deps.out(line);
  say('');
  say('Add storefront credentials, scopes and users with the admin commands against this URL:');
  say(
    `  LB_ADMIN_TOKEN=<admin token> npx livesearch-bridge admin credentials create --server ${base} --name <name> --key-stdin`,
  );
  return { code, url: base, bootstrapped };
}

/** How to point an MCP client at the Worker (Streamable HTTP with a bearer token). */
export function connectSnippet(base: string, workspace: string, token: string): string[] {
  const url = `${base}/mcp/${workspace}`;
  return [
    'Claude Code:',
    `  claude mcp add --transport http livesearch ${url} --header "Authorization: Bearer ${token}"`,
    'Other clients (JSON):',
    ...JSON.stringify(
      { mcpServers: { livesearch: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } },
      null,
      2,
    )
      .split('\n')
      .map((l) => `  ${l}`),
  ];
}

type BootstrapOutcome =
  | { readonly kind: 'created'; readonly adminToken: string; readonly mcpToken: string }
  | { readonly kind: 'initialised' }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * `POST /admin/v1/bootstrap`. A new deployment may take a moment to answer, so a 404, 503 or a network error is retried
 * a few times; a 401 is retried twice (an old version may still be serving) and then reported.
 */
export async function bootstrap(
  deps: Pick<SetupDeps, 'fetch' | 'sleep'>,
  base: string,
  secret: string,
  owner: { name: string; email?: string; workspace: string },
): Promise<BootstrapOutcome> {
  let unauthorized = 0;
  let last = 'The Worker did not answer.';
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt > 0) await deps.sleep(Math.min(1000 * attempt, 5000));
    let response: Response;
    try {
      response = await deps.fetch(`${base}/admin/v1/bootstrap`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'lb-bootstrap-secret': secret,
        },
        body: JSON.stringify({ owner }),
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      last = 'Could not reach the Worker.';
      continue;
    }
    if (response.status === 201) {
      const body = (await response.json()) as {
        adminToken?: { token?: string };
        mcpToken?: { token?: string };
      };
      if (typeof body.adminToken?.token !== 'string' || typeof body.mcpToken?.token !== 'string') {
        return { kind: 'failed', message: 'The Worker answered without tokens.' };
      }
      return { kind: 'created', adminToken: body.adminToken.token, mcpToken: body.mcpToken.token };
    }
    await response.body?.cancel();
    if (response.status === 409) return { kind: 'initialised' };
    if (response.status === 401) {
      last = 'The Worker refused the bootstrap secret.';
      if (++unauthorized >= 3) break;
      continue;
    }
    if (response.status === 429)
      return { kind: 'failed', message: 'Too many attempts. Wait a minute and run again.' };
    if (response.status === 400)
      return { kind: 'failed', message: 'The Worker refused the owner details (name or email).' };
    last = `The Worker answered HTTP ${response.status}.`;
  }
  return {
    kind: 'failed',
    message: `${last} The Worker is deployed; run pnpm cf:setup again to retry the bootstrap.`,
  };
}

// ---- real dependencies -----------------------------------------------------------------------------------------------

function writeNewPrivateFile(path: string, text: string): void {
  try {
    writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new SetupError(`${path} already exists. Choose another name or remove it first.`);
    }
    throw new SetupError(`Cannot write ${path}.`);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows has no such modes.
  }
}

export function realDeps(options: Pick<SetupOptions, 'accountId'>): SetupDeps {
  const env = options.accountId === undefined ? {} : { CLOUDFLARE_ACCOUNT_ID: options.accountId };
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  return {
    wrangler: nodeWrangler(env),
    fetch,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    prompt: interactive
      ? async (label, fallback) => {
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          try {
            const answer = (await rl.question(`${label}${fallback === '' ? '' : ` [${fallback}]`}: `)).trim();
            return answer === '' ? fallback : answer;
          } finally {
            rl.close();
          }
        }
      : undefined,
    env: { ...process.env, ...env },
    readTemplate: () => readFileSync(TEMPLATE_PATH, 'utf8'),
    writeLocalConfig: (text) => writeFileSync(LOCAL_CONFIG_PATH, text),
    writeNewPrivate: writeNewPrivateFile,
    tempSecretsFile: (json) => {
      const dir = mkdtempSync(join(tmpdir(), 'lb-cf-setup-'));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, 'secrets.json');
      writeFileSync(path, json, { mode: 0o600 });
      return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
    },
    randomBase64: (bytes) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64'),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    localConfigPath: LOCAL_CONFIG_PATH,
  };
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const options = parseOptions(argv);
    if (options === 'help') {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const result = await runSetup(options, realDeps(options));
    return result.code;
  } catch (error) {
    process.stderr.write(
      `cf:setup: ${error instanceof SetupError ? error.message : 'unexpected failure.'}\n`,
    );
    return 1;
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop() ?? '')) {
  process.exitCode = await main(process.argv.slice(2));
}
