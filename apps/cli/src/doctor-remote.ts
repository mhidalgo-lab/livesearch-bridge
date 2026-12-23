// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge doctor --remote <workspace URL>`: what a team server answers to one token. Three ordinary MCP
// requests (initialize, tools/list, the whoami tool), https only except on loopback, no redirect followed (the token
// would travel with it), answers capped. The token comes from LB_REMOTE_TOKEN, never from an argument, and nothing
// the server says is printed without being cleaned: the URL may point anywhere.
import {
  cleanText,
  type FetchLike,
  outboundFetch,
  readCapped,
  redact,
  VERSION,
} from '@livesearch-bridge/core';
import { ApiError, parseServer } from './admin/client.ts';
import { plain } from './admin/output.ts';
import type { Io } from './main.ts';

export const REMOTE_TOKEN_ENV = 'LB_REMOTE_TOKEN';

/** One exit code per outcome, so a script can tell them apart. */
export const REMOTE_EXIT = Object.freeze({
  ok: 0,
  failed: 1,
  usage: 2,
  unreachable: 3,
  notABridge: 4,
  unauthorized: 5,
  notFound: 6,
});

const USAGE = `Usage: ${REMOTE_TOKEN_ENV}=<token> livesearch-bridge doctor --remote https://host/mcp/<workspace>`;
const PROTOCOL_VERSION = '2025-11-25';
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** whoami sends one search upstream, which may be retried: longer than a plain request. */
const TIMEOUT_MS = 60_000;
const MAX_ITEMS = 200;

class Outcome extends Error {
  readonly exit: number;
  constructor(exit: number, message: string) {
    super(message);
    this.exit = exit;
  }
}

type Json = Record<string, unknown>;
const record = (v: unknown): Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
const items = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX_ITEMS) : []);

/** The JSON-RPC response with this id, from a JSON body or an event stream. */
function rpcMessage(body: string, contentType: string, id: number): Json | undefined {
  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const candidates = contentType.startsWith('text/event-stream')
    ? body.split(/\r?\n\r?\n/).map((event) =>
        parse(
          event
            .split(/\r?\n/)
            .flatMap((line) => (line.startsWith('data:') ? [line.slice(5).trimStart()] : []))
            .join('\n'),
        ),
      )
    : [parse(body)];
  return candidates.map(record).find((m) => m['jsonrpc'] === '2.0' && m['id'] === id);
}

/** What an HTTP refusal means. The bridge's own refusals are `{ error: { code, message } }`. */
function refusal(status: number, body: string): Outcome {
  let code: unknown;
  try {
    code = record(record(JSON.parse(body))['error'])['code'];
  } catch {
    code = undefined;
  }
  if (status >= 300 && status < 400)
    return new Outcome(
      REMOTE_EXIT.notABridge,
      `Not a bridge at this URL: it answered with a redirect (HTTP ${status}), which is not followed because the token would travel with it. Use the final URL.`,
    );
  if (status === 401)
    return new Outcome(
      REMOTE_EXIT.unauthorized,
      `Unauthorized (HTTP 401): the token is wrong, expired or revoked, or it is an admin token (an MCP token is needed).`,
    );
  if (status === 404 && code === 'LB_NOT_FOUND')
    return new Outcome(
      REMOTE_EXIT.notFound,
      'Not found (HTTP 404): no workspace of that name that this token can use (no grant or disabled look the same), or the path is wrong. It is /mcp/<workspace>.',
    );
  if (status === 403)
    return new Outcome(
      REMOTE_EXIT.failed,
      'Forbidden (HTTP 403): the server does not accept this host name (LB_SERVE_ALLOWED_HOSTS), or the access was removed.',
    );
  if (status === 429)
    return new Outcome(REMOTE_EXIT.failed, 'Rate limited (HTTP 429): wait a moment and run it again.');
  if (status >= 500)
    return new Outcome(REMOTE_EXIT.failed, `The server failed (HTTP ${status}). Check its log and /readyz.`);
  return new Outcome(
    REMOTE_EXIT.notABridge,
    `Not a bridge at this URL: it answered HTTP ${status}, not an MCP response.`,
  );
}

async function send(
  fetchImpl: FetchLike,
  url: string,
  token: string,
  id: number,
  method: string,
  params: Json,
): Promise<Json> {
  let status: number;
  let contentType: string;
  let text: string;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(method === 'initialize' ? {} : { 'mcp-protocol-version': PROTOCOL_VERSION }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    contentType = response.headers.get('content-type') ?? '';
    text = new TextDecoder().decode(await readCapped(response, MAX_RESPONSE_BYTES));
  } catch (error) {
    if (error instanceof Error && error.name === 'LbError')
      throw new Outcome(REMOTE_EXIT.notABridge, 'Not a bridge at this URL: the answer is far too large.');
    const code = record((error as { cause?: unknown }).cause)['code'];
    const why =
      typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code)
        ? code
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout'
          : 'no connection';
    throw new Outcome(
      REMOTE_EXIT.unreachable,
      `Unreachable: no answer from the server (${why}). Check the URL, the network and the TLS certificate.`,
    );
  }
  if (status !== 200) throw refusal(status, text);
  const message = rpcMessage(text, contentType, id);
  if (message === undefined)
    throw new Outcome(REMOTE_EXIT.notABridge, 'Not a bridge at this URL: the answer is not an MCP response.');
  if (message['error'] !== undefined)
    throw new Outcome(REMOTE_EXIT.failed, `The server refused ${method} with a protocol error.`);
  return record(message['result']);
}

function urlFrom(args: readonly string[]): string | undefined {
  const [first = '', second] = args;
  if (args.length === 2 && first === '--remote') return second;
  if (args.length === 1 && first.startsWith('--remote=')) return first.slice('--remote='.length);
  return undefined;
}

export async function doctorRemote(
  args: readonly string[],
  io: Io,
  fetchImpl: FetchLike = outboundFetch,
): Promise<number> {
  const given = urlFrom(args);
  if (given === undefined || given === '') {
    // Arguments are not echoed: somebody may have typed the token as one.
    io.err(USAGE);
    return REMOTE_EXIT.usage;
  }
  const token = io.env[REMOTE_TOKEN_ENV]?.trim() ?? '';
  if (!/^[\x21-\x7e]{1,4096}$/.test(token)) {
    io.err(`Set ${REMOTE_TOKEN_ENV} to the MCP token of the workspace.\n${USAGE}`);
    return REMOTE_EXIT.usage;
  }
  let url: string;
  try {
    url = parseServer(given, '--remote');
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    io.err(error.message);
    return REMOTE_EXIT.usage;
  }
  /** Text of the server, safe for a terminal: no control, bidi or zero-width characters, no token, bounded. */
  const safe = (v: unknown, max = 80): string =>
    typeof v === 'string' || typeof v === 'number'
      ? plain(cleanText(redact(String(v), [token]))).slice(0, max)
      : '?';
  const names = (v: unknown): string =>
    items(v)
      .map((n) => safe(n, 64))
      .join(', ');
  io.out(`Remote check of ${safe(url, 200)}`);
  try {
    const init = await send(fetchImpl, url, token, 1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'livesearch-bridge-doctor', version: VERSION },
    });
    const server = record(init['serverInfo']);
    if (server['name'] !== 'livesearch-bridge')
      throw new Outcome(
        REMOTE_EXIT.notABridge,
        `Not a bridge at this URL: the MCP server there calls itself "${safe(server['name'], 40)}".`,
      );
    io.out(`Server: livesearch-bridge ${safe(server['version'], 32)}. Token accepted.`);
    const listed = await send(fetchImpl, url, token, 2, 'tools/list', {});
    const tools = items(listed['tools']).map((t) => record(t)['name']);
    io.out(`Tools granted (${tools.length}): ${tools.length === 0 ? 'none' : names(tools)}`);
    if (!tools.includes('whoami')) {
      io.out('Scopes: not shown, this token is not granted the whoami tool.');
      io.out('Result: OK');
      return REMOTE_EXIT.ok;
    }
    const called = await send(fetchImpl, url, token, 3, 'tools/call', { name: 'whoami', arguments: {} });
    if (called['isError'] === true) {
      const code = record(record(called['_meta'])['livesearch-bridge/error'])['code'];
      throw new Outcome(REMOTE_EXIT.failed, `whoami failed: ${safe(code, 40)}.`);
    }
    const who = record(called['structuredContent']);
    const workspace = record(who['workspace']);
    if (workspace['workspace'] !== undefined)
      io.out(
        `Workspace: ${safe(workspace['workspace'])} (call budget ${safe(workspace['callBudget'])}, daily quota ${
          workspace['dailyQuota'] === null ? 'none' : safe(workspace['dailyQuota'])
        }, used today ${safe(workspace['usedToday'])}).`,
      );
    io.out('Scopes granted:');
    for (const value of items(who['scopes'])) {
      const s = record(value);
      io.out(
        `  ${safe(s['name'], 40)}: ${safe(s['environment'], 16)}, ${safe(s['api'], 24)}, ${
          s['viewId'] === undefined
            ? `store view ${safe(s['storeViewCode'], 64)}, ${safe(s['customerGroupLabel'])}`
            : `catalog view ${safe(s['viewId'], 128)}`
        }, admin ${safe(s['admin'], 40)}${s['default'] === true ? ' (default)' : ''}`,
      );
    }
    for (const [field, label] of [
      ['hiddenByBudget', 'Not offered because of the call budget'],
      ['hiddenWithoutAdmin', 'Not offered without an admin credential'],
    ] as const) {
      if (items(who[field]).length > 0) io.out(`${label}: ${names(who[field])}`);
    }
    const check = record(who['check']);
    io.out(
      `Connection check of the default scope: ${safe(check['status'], 16)}${check['code'] === undefined ? '' : ` (${safe(check['code'], 40)})`}`,
    );
    if (check['status'] !== 'ok') {
      io.out('Result: the server and the token work, but its connection to Live Search does not.');
      return REMOTE_EXIT.failed;
    }
    io.out('Result: OK');
    return REMOTE_EXIT.ok;
  } catch (error) {
    if (!(error instanceof Outcome)) throw error;
    io.err(error.message);
    return error.exit;
  }
}
