// SPDX-License-Identifier: Apache-2.0
// First owner of an empty database (ADR-0014, ADR-0016). `createFirstOwner` is the one implementation: the CLI's
// `admin init` (local database) and `POST /admin/v1/bootstrap` (a host without a local file, the Worker) both call it,
// so the rules and the one atomic batch are the same. The route is mounted only when the host sets a bootstrap secret.
import {
  constantTimeEqual,
  generateToken,
  hashToken,
  issueSetupCode,
  tokenExpiry,
} from '@livesearch-bridge/auth';
import { type Clock, DEFAULT_GROUPS, DEFAULT_LIMITS, type Random, uuidV4 } from '@livesearch-bridge/core';
import {
  type DeviceTokenRow,
  type GrantRow,
  type NewAuditRow,
  type Storage,
  StorageConflictError,
  type TokenScope,
  type UserRow,
  type WorkspaceRow,
} from '@livesearch-bridge/storage';
import { Hono } from 'hono';
import type { z } from 'zod';
import type { AppDeps } from '../deps.ts';
import type { AppEnv } from '../env.ts';
import { httpError } from '../http.ts';
import { AdminError, fromZod } from './errors.ts';
import type { OwnerInput } from './input.ts';
import type { RouteDoc } from './openapi.ts';
import * as S from './schemas.ts';
import { importBundle } from './transfer.ts';

export type FirstOwnerResult = z.infer<typeof S.bootstrapResult>;

export interface FirstOwnerDeps {
  readonly storage: Pick<Storage, 'bootstrap' | 'createSetupCode'>;
  readonly clock: Clock;
  readonly random: Random;
}

/** Thrown when the database already has users (nothing was written). */
export class AlreadyInitialisedError extends Error {
  override readonly name = 'AlreadyInitialisedError';
  constructor() {
    super('This database already has users.');
  }
}

/**
 * The first owner, a workspace, the owner's grant and two device tokens (`admin` and `mcp`, 90 days), with their audit
 * rows, in one atomic batch that writes only while no user exists. The tokens are in the result and nowhere else.
 */
export async function createFirstOwner(deps: FirstOwnerDeps, input: OwnerInput): Promise<FirstOwnerResult> {
  const now = deps.clock.now();
  const id = (): string => uuidV4(deps.random);
  const requestId = id();
  const owner: UserRow = {
    id: id(),
    email: input.email,
    name: input.name,
    role: 'owner',
    disabledAt: null,
    createdAt: now,
  };
  const workspace: WorkspaceRow = {
    id: id(),
    name: input.workspace,
    mode: 'stored',
    groups: [...DEFAULT_GROUPS],
    tools: null,
    callBudget: DEFAULT_LIMITS.callBudget,
    dailyQuota: null,
    defaultScope: null,
    memberScopes: false,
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
  const makeToken = async (name: string, scope: TokenScope) => {
    const generated = await generateToken((n) => deps.random.bytes(n));
    const row: DeviceTokenRow = {
      id: id(),
      userId: owner.id,
      name,
      scope,
      prefix: generated.prefix,
      hash: generated.hash,
      createdAt: now,
      expiresAt: tokenExpiry(now),
      lastUsedAt: null,
      revokedAt: null,
    };
    return { row, token: generated.token };
  };
  const adminToken = await makeToken('init admin', 'admin');
  const mcpToken = await makeToken('init mcp', 'mcp');
  const audited = (name: string, target: string, extra: Partial<NewAuditRow> = {}): NewAuditRow => ({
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
  });
  try {
    await deps.storage.bootstrap({
      user: owner,
      workspace,
      grant,
      tokens: [adminToken.row, mcpToken.row],
      audits: [
        audited('user.create', owner.id),
        audited('workspace.create', workspace.id, { workspaceId: workspace.id }),
        audited('grant.create', grant.id, { workspaceId: workspace.id }),
        audited('token.create', adminToken.row.id),
        audited('token.create', mcpToken.row.id),
      ],
    });
  } catch (error) {
    // Someone initialised the database between a check and the write: nothing was written.
    if (error instanceof StorageConflictError) throw new AlreadyInitialisedError();
    throw error;
  }
  // A setup code for the new owner, to bind a sign-in identity once the panel is configured (ADR-0017). It is
  // best-effort: the tokens are already written and must not be lost to a failure here.
  let setupCode: FirstOwnerResult['setupCode'] = null;
  try {
    const codeId = id();
    const issued = await issueSetupCode(
      { storage: deps.storage, random: deps.random },
      {
        id: codeId,
        now,
        userId: owner.id,
        createdBy: owner.id,
        audit: audited('setup-code.create', codeId),
      },
    );
    setupCode = { code: issued.code, expiresAt: issued.expiresAt };
  } catch {
    setupCode = null;
  }
  const view = (t: typeof adminToken, scope: TokenScope) => ({
    id: t.row.id,
    prefix: t.row.prefix,
    scope,
    expiresAt: t.row.expiresAt,
    token: t.token,
  });
  return {
    user: { id: owner.id, name: owner.name, email: owner.email, role: owner.role },
    workspace: { id: workspace.id, name: workspace.name },
    adminToken: view(adminToken, 'admin'),
    mcpToken: view(mcpToken, 'mcp'),
    setupCode,
  };
}

/** The OpenAPI entry of the bootstrap route (the document lists it; the app mounts it only with a secret). */
export const BOOTSTRAP_ROUTE_DOC: RouteDoc = {
  method: 'post',
  path: '/bootstrap',
  id: 'bootstrap',
  summary: 'Create the first owner of an empty database',
  description:
    'Exists only on a host started with a bootstrap secret (the Worker), and works only while the database has no users (409 afterwards). It is not behind a device token: send the secret in header `LB-Bootstrap-Secret`. Wrong or missing secrets count against the authentication failure throttle. Does what `admin init` does in one atomic batch and returns the two device tokens once. With `{"import": <bundle>}` and header `LB-Transfer-Key` it instead moves a `serve` database (made by `livesearch-bridge admin export`): the bundle is opened, validated, its credentials re-sealed under the first master key and everything written in one batch, device tokens included. A wrong transfer key or an invalid bundle is a 400 that never repeats bundle content.',
  access: 'bootstrap secret (no device token)',
  status: 201,
  body: S.bootstrapBody,
  response: S.bootstrapResult.or(S.bootstrapImportResult),
  public: true,
  headerParams: [
    { name: 'LB-Bootstrap-Secret', description: 'The host secret LB_BOOTSTRAP_SECRET.' },
    {
      name: 'LB-Transfer-Key',
      description: 'The transfer key of the bundle. Required with `{"import": ...}`, unused otherwise.',
      required: false,
    },
  ],
};

/** `POST /` of the sub-app mounted at `/admin/v1/bootstrap`. */
export function bootstrapRoute(deps: AppDeps, secret: string): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const secretDigest = hashToken(secret);
  app.post('/', async (c) => {
    // After the first owner exists the endpoint answers 409 whatever the secret.
    if ((await deps.storage.countOwners()) > 0) {
      return httpError(c, 409, 'LB_ADMIN_CONFLICT', 'This server is already initialised.');
    }
    const given = c.req.header('lb-bootstrap-secret') ?? '';
    // Both sides are hashed first, so the comparison is over equal-length strings whatever was sent.
    if (!constantTimeEqual(await hashToken(given), await secretDigest)) {
      const wait = await deps.throttle.fail(c.get('clientAddress'), deps.clock.now());
      if (wait > 0) {
        return httpError(c, 429, 'rate_limited', 'Too many failed attempts. Try again later.', {
          'Retry-After': String(wait),
        });
      }
      return httpError(c, 401, 'unauthorized', 'A valid bootstrap secret is required.');
    }
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return httpError(c, 400, 'LB_INPUT_INVALID', 'The body must be JSON.');
    }
    const parsed = S.bootstrapBody.safeParse(body);
    if (!parsed.success) return httpError(c, 400, 'LB_INPUT_INVALID', fromZod(parsed.error, 'body').message);
    if ('import' in parsed.data) {
      // A sealed bundle from `admin export`: opened with `LB-Transfer-Key`, written in one batch (P4-08).
      const transferKey = c.req.header('lb-transfer-key') ?? '';
      if (transferKey === '') {
        return httpError(c, 400, 'LB_INPUT_INVALID', 'Importing a bundle needs the header LB-Transfer-Key.');
      }
      try {
        return c.json(await importBundle(deps, parsed.data.import, transferKey), 201);
      } catch (error) {
        if (error instanceof AdminError)
          return httpError(c, error.status as 400 | 409, error.code, error.message);
        throw error;
      }
    }
    const owner = parsed.data.owner;
    const input: OwnerInput = {
      name: owner.name,
      email: owner.email ?? null,
      workspace: owner.workspace ?? 'default',
    };
    try {
      return c.json(await createFirstOwner(deps, input), 201);
    } catch (error) {
      if (error instanceof AlreadyInitialisedError) {
        return httpError(c, 409, 'LB_ADMIN_CONFLICT', 'This server is already initialised.');
      }
      throw error;
    }
  });
  return app;
}
