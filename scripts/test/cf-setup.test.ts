// SPDX-License-Identifier: Apache-2.0
// pnpm cf:setup with a fake wrangler runner and a fake Worker: no network, no account. Keys and tokens are generated here.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bootstrap,
  connectSnippet,
  defaultRateLimitBase,
  isNoSuchWorker,
  localConfig,
  nodeWrangler,
  parseOptions,
  runSetup,
  type SetupDeps,
  SetupError,
  type SetupOptions,
  stripJsonc,
  TEMPLATE_PATH,
  type WranglerResult,
  wranglerEntry,
} from '../cf-setup.ts';

const DB_ID = crypto.randomUUID();
const ok = (stdout = ''): WranglerResult => ({ code: 0, stdout, stderr: '' });
const bad = (stderr: string): WranglerResult => ({ code: 1, stdout: '', stderr });
const WORKERS_DEV_URL = 'https://livesearch-bridge.example-account.workers.dev';

interface Call {
  args: string[];
  input?: string;
  /** The secrets file as it was when wrangler ran (the real one is deleted afterwards). */
  secrets?: Record<string, string>;
}

interface World {
  readonly deps: SetupDeps;
  readonly calls: Call[];
  readonly out: string[];
  readonly err: string[];
  readonly files: Map<string, string>;
  readonly fetched: Array<{ url: string; headers: Headers; body: string }>;
  readonly removed: string[];
  localConfig: string | undefined;
}

interface Script {
  databases?: Array<{ name: string; uuid: string }>;
  /** Secret names on the Worker; undefined: the Worker does not exist. */
  secrets?: string[];
  secretListFailure?: string;
  /** What `deployments list` says when the secret list claimed the Worker is absent. */
  deploymentsFailure?: string;
  platform?: string;
  whoami?: WranglerResult;
  deployOutput?: string;
  deploy?: WranglerResult;
  deleteSecret?: WranglerResult;
  /** Answers of the fake Worker to the bootstrap call, in order; the last repeats. */
  bootstrap?: Array<'created' | 404 | 401 | 409 | 429 | 503 | 'down'>;
  prompts?: Record<string, string>;
  interactive?: boolean;
}

function world(script: Script = {}): World {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const files = new Map<string, string>();
  const fetched: World['fetched'] = [];
  const removed: string[] = [];
  const state: {
    databases: Array<{ name: string; uuid: string }>;
    answers: NonNullable<Script['bootstrap']>;
  } = {
    databases: [...(script.databases ?? [])],
    answers: [...(script.bootstrap ?? ['created'])],
  };
  const w: World = {
    calls,
    out,
    err,
    files,
    fetched,
    removed,
    localConfig: undefined,
    deps: undefined as never,
  };
  const wrangler: SetupDeps['wrangler'] = async (args, options = {}) => {
    const call: Call = { args: [...args], ...(options.input === undefined ? {} : { input: options.input }) };
    const at = args.indexOf('--secrets-file');
    if (at >= 0)
      call.secrets = JSON.parse(files.get(args[at + 1] as string) ?? '{}') as Record<string, string>;
    calls.push(call);
    const [a, b] = args;
    if (a === 'whoami') {
      return (
        script.whoami ??
        ok(JSON.stringify({ loggedIn: true, accounts: [{ id: 'acct1', name: 'Test account' }] }))
      );
    }
    if (a === 'd1' && b === 'list') return ok(JSON.stringify(state.databases));
    if (a === 'd1' && b === 'create') {
      state.databases.push({ name: args[2] as string, uuid: DB_ID });
      return ok('created');
    }
    if (a === 'secret' && b === 'list') {
      if (script.secretListFailure !== undefined) return bad(script.secretListFailure);
      if (script.secrets === undefined)
        return bad('There doesn\'t seem to be a Worker called "livesearch-bridge" [code: 10007]');
      return ok(JSON.stringify(script.secrets.map((name) => ({ name, type: 'secret_text' }))));
    }
    if (a === 'deployments' && b === 'list') {
      if (script.deploymentsFailure !== undefined) return bad(script.deploymentsFailure);
      if (script.secrets === undefined)
        return bad('This Worker does not exist on your account. [code: 10007]');
      return ok(JSON.stringify([{ id: 'd1' }]));
    }
    if (a === 'deploy') {
      return script.deploy ?? ok(script.deployOutput ?? `Uploaded\nDeployed ${WORKERS_DEV_URL}\n`);
    }
    if (a === 'secret' && b === 'delete') return script.deleteSecret ?? ok('deleted');
    return bad(`unexpected wrangler call: ${args.join(' ')}`);
  };
  let tokenSeq = 0;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    fetched.push({ url, headers: new Headers(init.headers), body: String(init.body) });
    const next = state.answers.length > 1 ? state.answers.shift() : state.answers[0];
    if (next === 'down') throw new TypeError('network');
    if (next === 'created') {
      tokenSeq++;
      return Response.json(
        {
          adminToken: { token: `lbt_adm${tokenSeq}_${crypto.randomUUID()}` },
          mcpToken: { token: `lbt_mcp${tokenSeq}_${crypto.randomUUID()}` },
        },
        { status: 201 },
      );
    }
    return new Response('{}', { status: next as number });
  }) as unknown as typeof fetch;
  let fileSeq = 0;
  const deps: SetupDeps = {
    wrangler,
    fetch: fakeFetch,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    prompt:
      script.interactive === true
        ? async (label, fallback) => script.prompts?.[label] ?? fallback
        : undefined,
    env: {},
    readTemplate: () => readFileSync(TEMPLATE_PATH, 'utf8'),
    writeLocalConfig: (t) => {
      w.localConfig = t;
    },
    writeNewPrivate: (path, text) => {
      if (files.has(path)) throw new SetupError(`${path} already exists.`);
      files.set(path, text);
    },
    tempSecretsFile: (json) => {
      const path = `/tmp/fake-secrets-${++fileSeq}.json`;
      files.set(path, json);
      return {
        path,
        remove: () => {
          files.delete(path);
          removed.push(path);
        },
      };
    },
    randomBase64: (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('base64'),
    sleep: async () => undefined,
    localConfigPath: '/fake/apps/worker/wrangler.local.jsonc',
    checkNewPrivate: (path) => {
      if (files.has(path)) throw new SetupError(`${path} already exists.`);
      if (path.startsWith('/nodir/')) throw new SetupError(`The folder of ${path} does not exist.`);
    },
    platform: script.platform ?? 'linux',
  };
  return Object.assign(w, { deps });
}

const options = (over: Partial<SetupOptions> = {}): SetupOptions => ({
  workerName: 'livesearch-bridge',
  databaseName: 'livesearch-bridge',
  plan: undefined,
  dryRun: false,
  forceBootstrap: false,
  ownerName: 'Ada',
  ownerEmail: 'ada@example.com',
  workspace: 'default',
  url: undefined,
  accountId: undefined,
  saveMasterKey: undefined,
  showMasterKey: false,
  tokensFile: undefined,
  forImport: false,
  bootstrapSecretFile: undefined,
  noCron: false,
  rateLimitBase: undefined,
  ...over,
});
const names = (w: World): string[] => w.calls.map((c) => c.args.slice(0, 2).join(' '));
const all = (w: World): string => [...w.out, ...w.err].join('\n');

describe('first run on an empty account', () => {
  it('creates the database, deploys with both secrets in one version, bootstraps, prints the tokens once and deletes the bootstrap secret', async () => {
    const w = world();
    const result = await runSetup(options(), w.deps);
    expect(result).toMatchObject({ code: 0, url: WORKERS_DEV_URL, bootstrapped: true });
    expect(names(w)).toEqual([
      'whoami --json',
      'd1 list',
      'd1 create',
      'd1 list',
      'secret list',
      'deployments list',
      'deploy --config',
      'secret delete',
    ]);
    // The secrets go in a file, never in an argument, and the file is removed.
    const deploy = w.calls.find((c) => c.args[0] === 'deploy') as Call;
    expect(Object.keys(deploy.secrets ?? {}).sort()).toEqual(['LB_BOOTSTRAP_SECRET', 'LB_MASTER_KEY']);
    expect(w.removed).toHaveLength(1);
    expect(w.files.size).toBe(0);
    const masterKey = deploy.secrets?.['LB_MASTER_KEY'] as string;
    const bootstrapSecret = deploy.secrets?.['LB_BOOTSTRAP_SECRET'] as string;
    expect(Buffer.from(masterKey, 'base64')).toHaveLength(32);
    expect(bootstrapSecret.length).toBeGreaterThanOrEqual(32);
    for (const c of w.calls) expect(c.args.join(' ')).not.toContain(masterKey);
    for (const c of w.calls) expect(c.args.join(' ')).not.toContain(bootstrapSecret);

    // The generated configuration holds the id; the committed template is untouched.
    expect(w.localConfig).toContain(DB_ID);
    expect(JSON.parse(stripJsonc(w.localConfig as string))).toMatchObject({
      name: 'livesearch-bridge',
      vars: { LB_PLAN: 'free' },
      d1_databases: [{ binding: 'DB', database_name: 'livesearch-bridge', database_id: DB_ID }],
    });
    expect(readFileSync(TEMPLATE_PATH, 'utf8')).not.toContain(DB_ID);

    // One bootstrap call, with the secret in the header only.
    expect(w.fetched).toHaveLength(1);
    expect(w.fetched[0]?.url).toBe(`${WORKERS_DEV_URL}/admin/v1/bootstrap`);
    expect(w.fetched[0]?.headers.get('lb-bootstrap-secret')).toBe(bootstrapSecret);
    expect(w.fetched[0]?.body).not.toContain(bootstrapSecret);
    expect(JSON.parse(w.fetched[0]?.body as string)).toEqual({
      owner: { name: 'Ada', email: 'ada@example.com', workspace: 'default' },
    });

    // The tokens appear once; the secrets never do.
    const text = all(w);
    expect((text.match(/lbt_adm1_/g) ?? []).length).toBe(1);
    expect(text).toMatch(/lbt_mcp1_/);
    expect(text).toContain('claude mcp add --transport http livesearch');
    expect(text).toContain(`${WORKERS_DEV_URL}/mcp/default`);
    expect(text).not.toContain(masterKey);
    expect(text).not.toContain(bootstrapSecret);
    // Nobody asked to keep the master key, and the user is told what that means.
    expect(w.err.join('\n')).toContain('No copy was kept');
  });

  it('saves the master key only when asked, and shows it only when asked', async () => {
    const saved = world();
    await runSetup(options({ saveMasterKey: '/safe/master.key', tokensFile: '/safe/tokens' }), saved.deps);
    const key = (saved.calls.find((c) => c.args[0] === 'deploy') as Call).secrets?.[
      'LB_MASTER_KEY'
    ] as string;
    expect(saved.files.get('/safe/master.key')).toBe(`${key}\n`);
    expect(saved.files.get('/safe/tokens')).toMatch(/^ADMIN=lbt_adm1_.*\nMCP=lbt_mcp1_/);
    expect(all(saved)).not.toContain(key);

    const shown = world();
    await runSetup(options({ showMasterKey: true }), shown.deps);
    const key2 = (shown.calls.find((c) => c.args[0] === 'deploy') as Call).secrets?.[
      'LB_MASTER_KEY'
    ] as string;
    expect(shown.err.filter((l) => l === key2)).toHaveLength(1);
    expect(shown.out.join('\n')).not.toContain(key2);
  });

  it('asks about the master key copy and the owner on a terminal', async () => {
    const w = world({
      interactive: true,
      prompts: {
        'Owner name': 'Grace',
        'Keep a copy of the new master key? A file name saves it there (mode 0600; not on Windows), - shows it once, empty keeps none':
          '/safe/key',
      },
    });
    await runSetup(options({ ownerName: undefined, ownerEmail: undefined }), w.deps);
    expect(JSON.parse(w.fetched[0]?.body as string).owner.name).toBe('Grace');
    expect(w.files.has('/safe/key')).toBe(true);
  });

  it('retries a Worker that is not ready yet', async () => {
    const w = world({ bootstrap: [404, 'down', 503, 'created'] });
    expect((await runSetup(options(), w.deps)).bootstrapped).toBe(true);
    expect(w.fetched).toHaveLength(4);
  });

  it('still deletes the bootstrap secret when the bootstrap cannot complete, and says how to retry', async () => {
    for (const answers of [[401], [429], [503], ['down']] as const) {
      const w = world({ bootstrap: [...answers] });
      await expect(runSetup(options(), w.deps)).rejects.toThrow(/pnpm cf:setup --bootstrap/);
      expect(names(w)).toContain('secret delete');
    }
    const refused = world({ bootstrap: [401] });
    await expect(runSetup(options(), refused.deps)).rejects.toThrow(/refused the bootstrap secret/);
    expect(refused.fetched).toHaveLength(3);
  });

  it('warns loudly when that delete fails too', async () => {
    const w = world({ bootstrap: [429], deleteSecret: bad('network') });
    await expect(runSetup(options(), w.deps)).rejects.toThrow(/Too many attempts/);
    expect(w.err.join('\n')).toContain('STILL SET');
  });

  it('shows or saves the tokens before it deletes the bootstrap secret, and prints them even when the file cannot be written', async () => {
    const w = world();
    const order: string[] = [];
    const out = w.deps.out;
    const wrangler = w.deps.wrangler;
    const deps: SetupDeps = {
      ...w.deps,
      out: (l) => {
        if (l.startsWith('lbt_adm')) order.push('printed');
        out(l);
      },
      wrangler: async (args, o) => {
        if (args[0] === 'secret' && args[1] === 'delete') order.push('delete');
        return wrangler(args, o);
      },
      writeNewPrivate: () => {
        order.push('file-failed');
        throw new SetupError('disk full');
      },
    };
    await runSetup(options({ tokensFile: '/safe/tokens' }), deps);
    expect(order).toEqual(['file-failed', 'printed', 'delete']);
    expect(w.err.join('\n')).toContain('Could not write the tokens file');
  });

  it('checks the tokens file, master key file and bootstrap secret file before any deploy', async () => {
    const taken = world();
    taken.files.set('/safe/tokens', 'x');
    await expect(runSetup(options({ tokensFile: '/safe/tokens' }), taken.deps)).rejects.toThrow(
      /already exists/,
    );
    expect(taken.calls).toEqual([]);
    const nodir = world();
    await expect(runSetup(options({ saveMasterKey: '/nodir/key' }), nodir.deps)).rejects.toThrow(/folder/);
    expect(nodir.calls).toEqual([]);
    const sec = world();
    await expect(
      runSetup(options({ forImport: true, bootstrapSecretFile: '/nodir/s' }), sec.deps),
    ).rejects.toThrow(/folder/);
    expect(sec.calls).toEqual([]);
  });

  it('says the tokens may be lost when a 409 follows an attempt without a clear answer', async () => {
    const w = world({ bootstrap: ['down', 409] });
    const result = await runSetup(options(), w.deps);
    expect(result.bootstrapped).toBe(false);
    expect(w.err.join('\n')).toMatch(/may have CREATED the owner/);
    expect(w.err.join('\n')).toContain('To recover');
    // A plain 409 is not alarming.
    const plain = world({ bootstrap: [409] });
    await runSetup(options(), plain.deps);
    expect(plain.err.join('\n')).not.toContain('CREATED');
  });

  it('reports an unreadable 201 as lost tokens', async () => {
    const w = world();
    const deps: SetupDeps = {
      ...w.deps,
      fetch: (async () => new Response('not json', { status: 201 })) as typeof fetch,
    };
    await expect(runSetup(options(), deps)).rejects.toThrow(/tokens are lost/);
    expect(names(w)).toContain('secret delete');
  });

  it('warns about Windows file protection and does not claim mode 0600 there', async () => {
    const w = world({ platform: 'win32' });
    await runSetup(options({ saveMasterKey: '/safe/key' }), w.deps);
    expect(w.err.join('\n')).toContain('ACL');
    expect(w.out.join('\n')).toContain('Windows: there is no mode 0600');
    const posix = world();
    await runSetup(options({ saveMasterKey: '/safe/key' }), posix.deps);
    expect(posix.out.join('\n')).toContain('(mode 0600)');
  });

  it('reports a failed removal of the bootstrap secret with the command to run, and exits non-zero', async () => {
    const w = world({ deleteSecret: bad('network') });
    const result = await runSetup(options(), w.deps);
    expect(result.code).toBe(1);
    expect(w.err.join('\n')).toContain(
      'npx wrangler secret delete LB_BOOTSTRAP_SECRET --name livesearch-bridge',
    );
  });
});

describe('running it again', () => {
  it('on a bootstrapped Worker it only deploys: no new keys, no bootstrap, no delete', async () => {
    const w = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secrets: ['LB_MASTER_KEY'],
    });
    const result = await runSetup(options(), w.deps);
    expect(result).toMatchObject({ code: 0, bootstrapped: false });
    expect(names(w)).toEqual(['whoami --json', 'd1 list', 'secret list', 'deploy --config']);
    const deploy = w.calls.find((c) => c.args[0] === 'deploy') as Call;
    expect(deploy.args).not.toContain('--secrets-file');
    // Dashboard variables survive, and without --plan the plan is not touched.
    expect(deploy.args).toContain('--keep-vars');
    expect(JSON.parse(stripJsonc(w.localConfig as string)).vars).not.toHaveProperty('LB_PLAN');
    expect(w.fetched).toEqual([]);
    expect(all(w)).toContain('<MCP token>');
    expect(all(w)).toContain('never replaced');
  });

  it('after an interrupted run it sets a fresh bootstrap secret, keeps the master key and finishes', async () => {
    const w = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secrets: ['LB_MASTER_KEY', 'LB_BOOTSTRAP_SECRET'],
      bootstrap: ['created'],
    });
    const result = await runSetup(options(), w.deps);
    expect(result.bootstrapped).toBe(true);
    const deploy = w.calls.find((c) => c.args[0] === 'deploy') as Call;
    expect(Object.keys(deploy.secrets ?? {})).toEqual(['LB_BOOTSTRAP_SECRET']);
    expect(names(w)).toContain('secret delete');
  });

  it('when the owner exists but the bootstrap secret is still there, a 409 skips it and still removes the secret', async () => {
    const w = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secrets: ['LB_MASTER_KEY', 'LB_BOOTSTRAP_SECRET'],
      bootstrap: [409],
    });
    const result = await runSetup(options(), w.deps);
    expect(result).toMatchObject({ code: 0, bootstrapped: false });
    expect(names(w)).toContain('secret delete');
    expect(all(w)).toContain('already has an owner');
  });

  it('generates a master key for an existing Worker that has none', async () => {
    const w = world({ databases: [{ name: 'livesearch-bridge', uuid: DB_ID }], secrets: [] });
    await runSetup(options(), w.deps);
    const deploy = w.calls.find((c) => c.args[0] === 'deploy') as Call;
    expect(Object.keys(deploy.secrets ?? {}).sort()).toEqual(['LB_BOOTSTRAP_SECRET', 'LB_MASTER_KEY']);
  });

  it('--bootstrap tries the owner even when no bootstrap secret is listed', async () => {
    const w = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secrets: ['LB_MASTER_KEY'],
      bootstrap: [409],
    });
    await runSetup(options({ forceBootstrap: true }), w.deps);
    expect(w.fetched).toHaveLength(1);
    expect(names(w)).toContain('secret delete');
  });
});

describe('refusals', () => {
  it('stops when wrangler is not logged in, and when the login has several accounts', async () => {
    const out = world({ whoami: bad('not logged in') });
    await expect(runSetup(options(), out.deps)).rejects.toThrow(/wrangler login/);
    expect(names(out)).toEqual(['whoami --json']);
    const many = world({
      whoami: ok(
        JSON.stringify({
          loggedIn: true,
          accounts: [
            { id: 'a', name: 'One' },
            { id: 'b', name: 'Two' },
          ],
        }),
      ),
    });
    await expect(runSetup(options(), many.deps)).rejects.toThrow(/--account-id/);
    const chosen = world({
      whoami: ok(
        JSON.stringify({
          loggedIn: true,
          accounts: [
            { id: 'a', name: 'One' },
            { id: 'b', name: 'Two' },
          ],
        }),
      ),
    });
    await runSetup(options({ accountId: 'b' }), chosen.deps);
  });

  it('sets the plan only when --plan is given, or for a new Worker', async () => {
    const explicit = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secrets: ['LB_MASTER_KEY'],
    });
    await runSetup(options({ plan: 'paid' }), explicit.deps);
    expect(JSON.parse(stripJsonc(explicit.localConfig as string)).vars.LB_PLAN).toBe('paid');
    const fresh = world();
    await runSetup(options(), fresh.deps);
    expect(JSON.parse(stripJsonc(fresh.localConfig as string)).vars.LB_PLAN).toBe('free');
    expect(fresh.calls.find((c) => c.args[0] === 'deploy')?.args).not.toContain('--keep-vars');
  });

  it('does not ask for an owner when only a leftover bootstrap secret is there (after an import)', async () => {
    const w = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secrets: ['LB_MASTER_KEY', 'LB_BOOTSTRAP_SECRET'],
      bootstrap: [409],
      interactive: true,
      prompts: { 'Owner name': 'Should not be asked' },
    });
    await runSetup(options({ ownerName: undefined, ownerEmail: undefined }), w.deps);
    expect(JSON.parse(w.fetched[0]?.body as string).owner.name).toBe('Owner');
    expect(names(w)).toContain('secret delete');
  });

  it('treats a Worker as new only on the exact "no such Worker" answer, confirmed a second time', async () => {
    const vague = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secretListFailure: 'Error: resource not found (zone could not find route)',
    });
    await expect(runSetup(options(), vague.deps)).rejects.toThrow(/nothing was changed/);
    expect(names(vague)).not.toContain('deploy --config');
    // The secret list says "absent" but the deployments list shows the Worker: stop.
    const contradicted = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secretListFailure: 'There doesn\'t seem to be a Worker called "livesearch-bridge"',
      deploymentsFailure: 'fetch failed: ETIMEDOUT',
    });
    await expect(runSetup(options(), contradicted.deps)).rejects.toThrow(/did not confirm/);
    expect(names(contradicted)).not.toContain('deploy --config');
    // A Worker with another name in the message is not "this Worker is absent".
    const other = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secretListFailure: 'There doesn\'t seem to be a Worker called "something-else"',
    });
    await expect(runSetup(options(), other.deps)).rejects.toThrow(/nothing was changed/);
  });

  it('never replaces a key when it cannot tell whether the Worker exists', async () => {
    const w = world({
      databases: [{ name: 'livesearch-bridge', uuid: DB_ID }],
      secretListFailure: 'fetch failed: ETIMEDOUT',
    });
    await expect(runSetup(options(), w.deps)).rejects.toThrow(/nothing was changed/);
    expect(names(w)).not.toContain('deploy --config');
    expect(w.fetched).toEqual([]);
  });

  it('removes secrets from wrangler output it shows', async () => {
    const w = world();
    const original = w.deps.wrangler;
    const deps: SetupDeps = {
      ...w.deps,
      wrangler: async (args, o) => {
        if (args[0] !== 'deploy') return original(args, o);
        const file = JSON.parse(
          w.files.get(args[args.indexOf('--secrets-file') + 1] as string) as string,
        ) as Record<string, string>;
        return bad(`failed with ${file['LB_MASTER_KEY']} and ${file['LB_BOOTSTRAP_SECRET']}`);
      },
    };
    const error = await runSetup(options(), deps).catch((e: Error) => e);
    expect((error as Error).message).toContain('The deploy failed.');
    expect((error as Error).message).toContain('[removed]');
    expect(w.removed).toHaveLength(1);
  });

  it('explains a deploy that uploaded the code but could not add the cron trigger', async () => {
    const w = world({
      deploy: bad(
        'Trigger configuration was only partially updated:\n  This account has reached the Workers Free limit of 5 cron triggers per account. [code: 10072]',
      ),
    });
    const error = await runSetup(options(), w.deps).catch((e: Error) => e);
    expect((error as Error).message).toContain('no cron trigger left');
    expect((error as Error).message).toContain('--no-cron');
    expect(w.removed).toHaveLength(1);
  });

  it('leaves the cron trigger out with --no-cron, and recognises the newer "not found" answer', () => {
    const template = readFileSync(TEMPLATE_PATH, 'utf8');
    const text = localConfig({
      template,
      workerName: 'w',
      databaseName: 'w',
      databaseId: DB_ID,
      plan: undefined,
      noCron: true,
    });
    expect(JSON.parse(stripJsonc(text)).triggers).toEqual({ crons: [] });
    expect(parseOptions(['--no-cron'])).toMatchObject({ noCron: true });
    expect(isNoSuchWorker('Worker "w" not found.', 'w')).toBe(true);
    expect(isNoSuchWorker('Worker "other" not found.', 'w')).toBe(false);
  });

  it('takes only a workers.dev URL that belongs to this Worker', async () => {
    const w = world({
      deployOutput:
        'Bound to https://other-worker.acct.workers.dev and https://livesearch-bridge-staging.acct.workers.dev\nDeployed https://livesearch-bridge.acct.workers.dev\n',
    });
    expect((await runSetup(options(), w.deps)).url).toBe('https://livesearch-bridge.acct.workers.dev');
    const none = world({ deployOutput: 'See https://other-worker.acct.workers.dev' });
    await expect(runSetup(options(), none.deps)).rejects.toThrow(/--url/);
  });

  it('asks for --url when wrangler does not print one', async () => {
    const w = world({ deployOutput: 'Deployed.' });
    await expect(runSetup(options(), w.deps)).rejects.toThrow(/--url/);
    const custom = world({ deployOutput: 'Deployed.' });
    const result = await runSetup(options({ url: 'https://search.example.com' }), custom.deps);
    expect(result.url).toBe('https://search.example.com');
  });
});

describe('--dry-run', () => {
  it('changes nothing: no create, no secrets, no deploy, no file', async () => {
    const w = world();
    const result = await runSetup(options({ dryRun: true }), w.deps);
    expect(result.code).toBe(0);
    expect(names(w)).toEqual(['whoami --json', 'd1 list', 'secret list', 'deployments list']);
    expect(w.localConfig).toBeUndefined();
    expect(w.fetched).toEqual([]);
    expect(all(w)).toContain('Would create the D1 database');
    expect(all(w)).toContain('Dry run');
  });

  it('reports what exists', async () => {
    const w = world({ databases: [{ name: 'livesearch-bridge', uuid: DB_ID }], secrets: ['LB_MASTER_KEY'] });
    await runSetup(options({ dryRun: true }), w.deps);
    expect(all(w)).toContain('exists; reusing it');
    expect(all(w)).toContain('deploy the current code');
    expect(names(w)).not.toContain('deploy --config');
  });
});

describe('--for-import', () => {
  it('deploys an empty Worker and keeps the bootstrap secret in a file instead of using it', async () => {
    const w = world();
    const result = await runSetup(
      options({ forImport: true, bootstrapSecretFile: '/safe/bootstrap.secret' }),
      w.deps,
    );
    expect(result).toMatchObject({ code: 0, bootstrapped: false });
    expect(w.fetched).toEqual([]);
    expect(names(w)).not.toContain('secret delete');
    const deploy = w.calls.find((c) => c.args[0] === 'deploy') as Call;
    expect(w.files.get('/safe/bootstrap.secret')).toBe(`${deploy.secrets?.['LB_BOOTSTRAP_SECRET']}\n`);
    expect(all(w)).not.toContain(deploy.secrets?.['LB_BOOTSTRAP_SECRET'] as string);
    expect(all(w)).toContain('admin import --url');
  });

  it('refuses a Worker that already has an owner', async () => {
    const w = world({ databases: [{ name: 'livesearch-bridge', uuid: DB_ID }], secrets: ['LB_MASTER_KEY'] });
    await expect(
      runSetup(options({ forImport: true, bootstrapSecretFile: '/safe/b' }), w.deps),
    ).rejects.toThrow(/already has an owner/);
    expect(names(w)).not.toContain('deploy --config');
  });

  it('needs the secret file flag, and only with --for-import', () => {
    expect(() => parseOptions(['--for-import'])).toThrow(SetupError);
    expect(() => parseOptions(['--bootstrap-secret-file', 'x'])).toThrow(SetupError);
    expect(parseOptions(['--for-import', '--bootstrap-secret-file', 'x'])).toMatchObject({ forImport: true });
  });
});

describe('bootstrap call', () => {
  it('maps the answers: 400, 429 and 409', async () => {
    const run = (status: number) =>
      bootstrap(
        {
          fetch: (async () => new Response('{}', { status })) as unknown as typeof fetch,
          sleep: async () => undefined,
        },
        'https://w.example.com',
        'x'.repeat(40),
        { name: 'A', workspace: 'default' },
      );
    expect((await run(409)).kind).toBe('initialised');
    expect((await run(429)).kind).toBe('failed');
    expect((await run(400)).kind).toBe('failed');
  });
});

describe('configuration and options', () => {
  it('strips comments and trailing commas without touching strings', () => {
    const text = '{ // c\n "a": "x // not a comment", /* b */ "b": [1, 2,], }';
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: 'x // not a comment', b: [1, 2] });
  });

  it('builds the local file from the committed template and keeps everything else', () => {
    const template = readFileSync(TEMPLATE_PATH, 'utf8');
    const text = localConfig({
      template,
      workerName: 'my-search',
      databaseName: 'my-db',
      databaseId: DB_ID,
      plan: 'paid',
    });
    const parsed = JSON.parse(stripJsonc(text));
    const original = JSON.parse(stripJsonc(template));
    expect(parsed.name).toBe('my-search');
    expect(parsed.vars.LB_PLAN).toBe('paid');
    expect(parsed.d1_databases[0]).toEqual({ binding: 'DB', database_name: 'my-db', database_id: DB_ID });
    expect(parsed.main).toBe(original.main);
    expect(parsed.compatibility_date).toBe(original.compatibility_date);
    // The committed template names no account-specific database.
    expect(original.d1_databases[0].database_id).toBeUndefined();
  });

  it('gives each Worker its own Rate Limiting namespace ids', () => {
    const template = readFileSync(TEMPLATE_PATH, 'utf8');
    const ids = (name: string, base?: number): string[] =>
      JSON.parse(
        stripJsonc(
          localConfig({
            template,
            workerName: name,
            databaseName: name,
            databaseId: DB_ID,
            plan: undefined,
            rateLimitBase: base ?? defaultRateLimitBase(name),
          }),
        ),
      ).ratelimits.map((r: { namespace_id: string }) => r.namespace_id);
    const a = ids('worker-a');
    expect(a).toHaveLength(6);
    expect(new Set(a).size).toBe(6);
    expect(ids('worker-a')).toEqual(a);
    expect(ids('worker-b')).not.toEqual(a);
    expect(ids('worker-a', 777)).toEqual(['777', '778', '779', '780', '781', '782']);
    expect(parseOptions(['--ratelimit-namespace-base', '5000'])).toMatchObject({ rateLimitBase: 5000 });
    expect(() => parseOptions(['--ratelimit-namespace-base', 'x'])).toThrow(/positive integer/);
  });

  it('validates the flags', () => {
    expect(parseOptions(['--help'])).toBe('help');
    expect(parseOptions(['--worker-name', 'my-search', '--plan', 'paid', '--dry-run'])).toMatchObject({
      workerName: 'my-search',
      databaseName: 'my-search',
      plan: 'paid',
      dryRun: true,
    });
    for (const bad of [
      ['--worker-name', 'Bad Name'],
      ['--plan', 'enterprise'],
      ['--url', 'http://example.com'],
      ['--url', 'https://user:pw@example.com'],
      ['--workspace', '1x'],
      ['--surprise'],
      ['stray'],
      ['--save-master-key', 'a', '--tokens-file', 'a'],
    ]) {
      expect(() => parseOptions(bad), bad.join(' ')).toThrow(SetupError);
    }
  });

  it('prints a connect snippet for Claude Code and for JSON clients', () => {
    const lines = connectSnippet('https://w.example.com', 'team').join('\n');
    // The token is not in the command line: an environment variable stands in for it.
    expect(lines).toContain('Bearer $LB_MCP_TOKEN');
    expect(lines).not.toContain('lbt_');
    expect(lines).toContain('claude mcp add --transport http livesearch https://w.example.com/mcp/team');
    expect(lines).toContain('"url": "https://w.example.com/mcp/team"');
  });
});

describe('running wrangler', () => {
  it('starts the repository wrangler with Node itself and no shell, which is what makes Windows work', async () => {
    expect(wranglerEntry()).toMatch(/wrangler[\\/]bin[\\/]wrangler\.js$/);
    const result = await nodeWrangler({})(['--version']);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/\d+\.\d+\.\d+/);
  });
});
