// SPDX-License-Identifier: Apache-2.0
// What the admin commands talk to: the REST API of a server (remote) or the same routes in this process (local).
import type { LocalApp } from './local.ts';

export interface ApiResult {
  readonly status: number;
  readonly body: unknown;
}

export interface AdminClient {
  readonly kind: 'local' | 'remote';
  request(method: string, path: string, body?: unknown): Promise<ApiResult>;
}

/** A refusal or failure from the API, with our own code and sentence. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_RESPONSE_CHARS = 4 * 1024 * 1024;

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_RESPONSE_CHARS)
    throw new ApiError(response.status, 'LB_UPSTREAM_ERROR', 'The answer is too large.');
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(
      response.status,
      'LB_UPSTREAM_ERROR',
      'The server did not answer with JSON. Is the URL the livesearch-bridge server?',
    );
  }
}

function init(method: string, body: unknown, headers: Record<string, string>): RequestInit {
  return {
    method,
    headers: {
      accept: 'application/json',
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  };
}

export function localClient(app: LocalApp): AdminClient {
  return {
    kind: 'local',
    async request(method, path, body) {
      const response = await Promise.resolve(
        app.fetch(new Request(`http://local.invalid/admin/v1${path}`, init(method, body, {}))),
      );
      return { status: response.status, body: await readBody(response) };
    },
  };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** `https://host[/base]`, or `http://` for loopback only: the admin token must not cross a network in clear text. */
export function parseServer(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ApiError(
      0,
      'LB_INPUT_INVALID',
      '--server must be a URL such as https://livesearch.example.com',
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new ApiError(
      0,
      'LB_INPUT_INVALID',
      '--server must not contain credentials; the admin token comes from LB_ADMIN_TOKEN.',
    );
  }
  if (url.search !== '' || url.hash !== '')
    throw new ApiError(0, 'LB_INPUT_INVALID', '--server must not have a query or fragment.');
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) {
    throw new ApiError(
      0,
      'LB_INPUT_INVALID',
      '--server must use https (http is allowed for localhost only).',
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ApiError(0, 'LB_INPUT_INVALID', '--server must use https.');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function remoteClient(server: string, token: string, fetchImpl: typeof fetch = fetch): AdminClient {
  const base = parseServer(server);
  return {
    kind: 'remote',
    async request(method, path, body) {
      let response: Response;
      try {
        response = await fetchImpl(`${base}/admin/v1${path}`, {
          ...init(method, body, { authorization: `Bearer ${token}` }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        throw new ApiError(
          0,
          'LB_UPSTREAM_UNAVAILABLE',
          'Could not reach the server. Check --server and the network.',
        );
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ApiError(
          response.status,
          'LB_UPSTREAM_ERROR',
          'The server answered with a redirect, which is not followed (the token would travel with it). Use the final URL.',
        );
      }
      return { status: response.status, body: await readBody(response) };
    },
  };
}

/** The JSON of a successful call, or an `ApiError` carrying the API's own code and message. */
export async function call(
  client: AdminClient,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const result = await client.request(method, path, body);
  if (result.status >= 200 && result.status < 300) return result.body;
  const error = (result.body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  throw new ApiError(
    result.status,
    typeof error?.code === 'string' ? error.code : 'LB_INTERNAL',
    typeof error?.message === 'string'
      ? error.message.slice(0, 500)
      : `The server answered HTTP ${result.status}.`,
  );
}
