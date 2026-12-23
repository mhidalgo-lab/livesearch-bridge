// SPDX-License-Identifier: Apache-2.0
// Reads a key from the operating system's keychain with the system's own tool (ADR-0024): `secret-tool` (Linux),
// `security` (macOS), Windows PowerShell (the user's PasswordVault). stdio only. The tool is started by absolute path,
// with an argument array and no shell, a time limit and an output cap; its error output is never read. The entry name
// is configuration, not a secret; the key only ever travels on the tool's standard output.
import { spawnSync } from 'node:child_process';
import { win32 } from 'node:path';

/** Every entry is stored under this service (macOS, Linux) or resource (Windows), with the configured name. */
export const KEYCHAIN_SERVICE = 'livesearch-bridge';

/** An entry name: nothing that could read as an option, a path or a script. */
export const KEYCHAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;

/** A locked keyring may ask the person to unlock it; longer than this and the server starts without the key. */
export const KEYCHAIN_TIMEOUT_MS = 15_000;
/** A key is at most 512 characters; anything near this is not one. */
export const KEYCHAIN_MAX_BYTES = 4096;

export interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  /** The command did not run to its end. */
  readonly error?: 'missing' | 'timeout' | 'too-large' | 'failed';
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly maxBytes: number;
  },
) => CommandResult;

export const systemRunner: CommandRunner = (command, args, options) => {
  const r = spawnSync(command, [...args], {
    env: { ...options.env },
    shell: false,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: options.timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: options.maxBytes,
    windowsHide: true,
  });
  if (r.error === undefined) return { status: r.status, stdout: r.stdout };
  const code = (r.error as NodeJS.ErrnoException).code;
  const error =
    code === 'ENOENT'
      ? 'missing'
      : code === 'ETIMEDOUT'
        ? 'timeout'
        : code === 'ENOBUFS'
          ? 'too-large'
          : 'failed';
  return { status: r.status, stdout: '', error };
};

export type KeychainProblem = 'not-found' | 'no-tool' | 'unsupported' | 'timeout' | 'too-large' | 'failed';

export const KEYCHAIN_PROBLEM_TEXT: Readonly<Record<KeychainProblem, string>> = {
  'not-found': 'no such entry, or the keychain cannot be reached',
  'no-tool': 'the system tool that reads the keychain was not found',
  unsupported: 'there is no keychain support for this platform',
  timeout: 'the keychain did not answer in time (is it locked?)',
  'too-large': 'the answer is too large to be a key',
  failed: 'the keychain could not be read',
};

export type KeychainResult =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly problem: KeychainProblem };

/** The name goes to PowerShell in this variable, never into the script text. */
export const WINDOWS_NAME_VARIABLE = 'LIVESEARCH_BRIDGE_KEYCHAIN_NAME';

/** A constant: no value is ever placed in it. 44 means "no such entry" (0x80070490), as `security` answers. */
export const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  [void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]',
  '  $vault = New-Object Windows.Security.Credentials.PasswordVault',
  `  $entry = $vault.Retrieve('${KEYCHAIN_SERVICE}', $env:${WINDOWS_NAME_VARIABLE})`,
  '  $entry.RetrievePassword()',
  '  [Console]::Out.Write($entry.Password)',
  '} catch {',
  '  $e = $_.Exception',
  '  while ($e.InnerException) { $e = $e.InnerException }',
  '  if ($e.HResult -eq -2147023728) { exit 44 }',
  '  exit 1',
  '}',
].join('\n');

interface Invocation {
  /** Candidate paths of the tool, first one that exists wins. */
  readonly commands: readonly string[];
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly notFoundStatus: number;
}

function invocation(
  name: string,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string>>,
): Invocation | undefined {
  if (platform === 'linux')
    return {
      commands: ['/usr/bin/secret-tool', '/run/current-system/sw/bin/secret-tool'],
      args: ['lookup', 'service', KEYCHAIN_SERVICE, 'account', name],
      env,
      notFoundStatus: 1,
    };
  if (platform === 'darwin')
    return {
      commands: ['/usr/bin/security'],
      args: ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', name, '-w'],
      env,
      notFoundStatus: 44,
    };
  if (platform === 'win32') {
    const given = env['SystemRoot'] ?? env['SYSTEMROOT'];
    const root = given !== undefined && /^[A-Za-z]:\\/.test(given) ? given : 'C:\\Windows';
    return {
      commands: [win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')],
      args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT],
      env: { ...env, [WINDOWS_NAME_VARIABLE]: name },
      notFoundStatus: 44,
    };
  }
  return undefined;
}

export interface KeychainOptions {
  readonly platform: NodeJS.Platform;
  readonly run: CommandRunner;
  /** The process environment: the tool needs it (session bus, home); our own settings are left out. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The entry `name`, which the caller has already checked against `KEYCHAIN_NAME_RE`. */
export function readKeychain(name: string, options: KeychainOptions): KeychainResult {
  if (!KEYCHAIN_NAME_RE.test(name)) return { ok: false, problem: 'failed' };
  const env = Object.fromEntries(
    Object.entries(options.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !e[0].startsWith('LB_'),
    ),
  );
  const call = invocation(name, options.platform, env);
  if (call === undefined) return { ok: false, problem: 'unsupported' };
  for (const command of call.commands) {
    const r = options.run(command, call.args, {
      env: call.env,
      timeoutMs: KEYCHAIN_TIMEOUT_MS,
      maxBytes: KEYCHAIN_MAX_BYTES,
    });
    if (r.error === 'missing') continue;
    if (r.error !== undefined) return { ok: false, problem: r.error };
    if (r.status === call.notFoundStatus) return { ok: false, problem: 'not-found' };
    if (r.status !== 0) return { ok: false, problem: 'failed' };
    const value = r.stdout.replace(/\r?\n$/, '');
    return value === '' ? { ok: false, problem: 'not-found' } : { ok: true, value };
  }
  return { ok: false, problem: 'no-tool' };
}
