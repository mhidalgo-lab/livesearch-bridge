// SPDX-License-Identifier: Apache-2.0
// Data for the specs that need a populated panel (audit, usage, screenshots): a small admin API client that authenticates
// with the admin token `admin init` printed, and `seedStore`, which fills a throwaway server with the synthetic outdoor
// store (credential, scopes of each API kind, workspaces, people, grants, a device token and some real tool calls over
// MCP against the fake Live Search). Everything the screenshots show comes from here and from `server.ts`.
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FAKE_TENANT_ID,
  FAKE_VIEW_ID,
} from '../packages/core/test/harness/index.ts';
import type { TestServer } from './server.ts';

export { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE, FAKE_TENANT_ID, FAKE_VIEW_ID };

export interface Person {
  readonly sub: string;
  readonly name: string;
  readonly email: string;
}
/** Synthetic people of the outdoor store besides the owner (see `OWNER` in server.ts). */
export const ADMIN_PERSON: Person = {
  sub: 'admin-sub',
  name: 'Maya Trekker',
  email: 'maya.trekker@example.com',
};
export const MEMBER_PERSON: Person = {
  sub: 'member-sub',
  name: 'Theo Ridgeway',
  email: 'theo.ridgeway@example.com',
};
export const SECOND_MEMBER: Person = {
  sub: 'member2-sub',
  name: 'Priya Fellwalker',
  email: 'priya.fellwalker@example.com',
};

export interface ApiAnswer<T = Record<string, unknown>> {
  readonly status: number;
  readonly body: T;
}

/** A call to the admin API as the owner (the admin device token). Throws unless `expect` (default 2xx) matches. */
export async function adminApi<T = Record<string, unknown>>(
  server: TestServer,
  method: string,
  path: string,
  body?: unknown,
  expect: (status: number) => boolean = (s) => s >= 200 && s < 300,
): Promise<ApiAnswer<T>> {
  const response = await fetch(`${server.base}/admin/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${server.adminToken}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = (text === '' ? {} : JSON.parse(text)) as T;
  if (!expect(response.status)) {
    throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
  }
  return { status: response.status, body: parsed };
}

interface Created {
  readonly id: string;
}

export const STOREFRONT_SCOPE = {
  api: 'search',
  environment: 'production',
  environmentId: FAKE_ENVIRONMENT_ID,
  ...FAKE_STORE,
} as const;

export interface Seeded {
  readonly credentialId: string;
  readonly scopeIds: Readonly<Record<string, string>>;
  readonly workspaceIds: Readonly<Record<string, string>>;
  readonly userIds: Readonly<Record<string, string>>;
  /** An mcp device token of the member (secret: tests may type it, never log it). */
  readonly memberToken: string;
}

/** One JSON-RPC request over Streamable HTTP; the answer is JSON or a single server-sent event. */
async function rpc(
  url: string,
  token: string,
  session: string | undefined,
  id: number | undefined,
  method: string,
  params: Record<string, unknown>,
): Promise<{ session: string | undefined; result: unknown }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session === undefined ? {} : { 'mcp-session-id': session }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} answered ${response.status}: ${text.slice(0, 200)}`);
  const data = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? '');
  return {
    session: response.headers.get('mcp-session-id') ?? session,
    result: data === '' ? undefined : (JSON.parse(data) as { result?: unknown }).result,
  };
}

/** One tool call over MCP with a device token, from a client that cannot ask anybody (no elicitation). */
export async function callTool(
  server: TestServer,
  workspace: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const url = `${server.base}/mcp/${workspace}`;
  const init = await rpc(url, token, undefined, 1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e-writes', version: '0.0.0' },
  });
  await rpc(url, token, init.session, undefined, 'notifications/initialized', {});
  return (await rpc(url, token, init.session, 2, 'tools/call', { name, arguments: args })).result;
}

/** Runs real tool calls (the audit log and the usage counters record them) as a member with a device token. */
async function callTools(
  server: TestServer,
  workspace: string,
  token: string,
  whoamis: number,
): Promise<void> {
  const url = `${server.base}/mcp/${workspace}`;
  const init = await rpc(url, token, undefined, 1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e-seed', version: '0.0.0' },
  });
  await rpc(url, token, init.session, undefined, 'notifications/initialized', {});
  let id = 2;
  const call = (name: string, args: Record<string, unknown>) =>
    rpc(url, token, init.session, id++, 'tools/call', { name, arguments: args });
  for (let i = 0; i < whoamis; i++) await call('whoami', { probe: false });
  await call('search_products', { phrase: 'tent' });
  await call('search_products', { phrase: 'stove' });
  await call('get_facets', { phrase: 'tent' });
  // A call the server refuses: the audit log shows an error outcome.
  await call('search_products', { phrase: 'tent', scope: 'no-such-scope' });
}

/** Fills the server with the synthetic store. Idempotent only on an empty server: call it once per server. */
export async function seedStore(server: TestServer): Promise<Seeded> {
  const credential = await adminApi<Created>(server, 'POST', '/credentials', {
    name: 'summit-key',
    key: FAKE_API_KEY,
  });
  const scopeIds: Record<string, string> = {};
  const scope = async (name: string, config: Record<string, unknown>, credentialId?: string) => {
    const made = await adminApi<Created>(server, 'POST', '/scopes', {
      name,
      config,
      ...(credentialId === undefined ? {} : { credentialId }),
    });
    scopeIds[name] = made.body.id;
  };
  await scope('summit', STOREFRONT_SCOPE, credential.body.id);
  await scope('summit-catalog', { ...STOREFRONT_SCOPE, api: 'catalog-service' }, credential.body.id);
  await scope('summit-optimizer', {
    api: 'optimizer',
    environment: 'production',
    region: 'na1',
    tenantId: FAKE_TENANT_ID,
    viewId: FAKE_VIEW_ID,
  });

  const workspaceIds: Record<string, string> = {};
  const workspace = async (body: Record<string, unknown>) => {
    const made = await adminApi<Created>(server, 'POST', '/workspaces', body);
    workspaceIds[String(body['name'])] = made.body.id;
  };
  await workspace({
    name: 'base-camp',
    mode: 'stored',
    groups: ['core', 'search', 'catalog', 'diagnostics'],
    tools: null,
    callBudget: 20,
    dailyQuota: 500,
    defaultScope: 'summit',
    scopes: ['summit', 'summit-catalog'],
    memberScopes: true,
  });
  await workspace({
    name: 'trail-guides',
    mode: 'pass-through',
    groups: ['core', 'search'],
    tools: null,
    callBudget: 10,
    dailyQuota: null,
    defaultScope: null,
    scopes: [],
  });

  const userIds: Record<string, string> = {};
  for (const [person, role] of [
    [ADMIN_PERSON, 'admin'],
    [MEMBER_PERSON, 'member'],
    [SECOND_MEMBER, 'member'],
  ] as const) {
    const made = await adminApi<Created>(server, 'POST', '/users', {
      name: person.name,
      email: person.email,
      role,
    });
    userIds[person.name] = made.body.id;
  }
  for (const [who, ws, scopes] of [
    [MEMBER_PERSON.name, 'base-camp', null],
    [SECOND_MEMBER.name, 'base-camp', ['summit']],
    [ADMIN_PERSON.name, 'base-camp', null],
    [MEMBER_PERSON.name, 'trail-guides', null],
  ] as const) {
    await adminApi(server, 'POST', '/grants', {
      workspaceId: workspaceIds[ws],
      userId: userIds[who],
      scopes,
      groups: null,
      tools: null,
      callBudget: null,
    });
  }
  const token = await adminApi<{ token: string }>(
    server,
    'POST',
    `/users/${userIds[MEMBER_PERSON.name]}/tokens`,
    {
      name: 'Laptop agent',
      scope: 'mcp',
    },
  );
  // 55 rows of tool calls: more than the 50 of one audit page, so paging has a second page.
  await callTools(server, 'base-camp', token.body.token, 52);
  return {
    credentialId: credential.body.id,
    scopeIds,
    workspaceIds,
    userIds,
    memberToken: token.body.token,
  };
}
