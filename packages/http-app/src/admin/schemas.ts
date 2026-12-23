// SPDX-License-Identifier: Apache-2.0
// Request and response schemas of the admin API. The OpenAPI document is built from these same schemas (P3-09), so the
// contract and the validation cannot drift. Request objects are strict: an unknown field is an error.
import {
  DEFAULT_LIMITS,
  ENVIRONMENT_TYPES,
  HARD_LIMITS,
  isScopeName,
  OPTIMIZER_REGIONS,
  TOOL_GROUPS,
} from '@livesearch-bridge/core';
import { ROLES, TOKEN_SCOPES } from '@livesearch-bridge/storage';
import { z } from 'zod';
import { pageLinks, pageQueryFields } from './paging.ts';

// Printable text without control or format characters (no line breaks, no bidi tricks).
const PRINTABLE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const KEY_TEXT = /^[\x21-\x7e]+$/;
/** The defaults of a scope, the same as in a YAML configuration (apps/cli config.ts). */
const SCOPE_DEFAULTS = {
  environment: 'production' as const,
  websiteCode: 'base',
  storeCode: 'main_website_store',
  storeViewCode: 'default',
  customerGroup: '0',
};
const ID_TEXT = /^[A-Za-z0-9_.:-]{1,64}$/;

export const idParam = z.string().regex(ID_TEXT, 'must be a record id');
export const displayName = z.string().trim().min(1).max(100).regex(PRINTABLE, 'must be printable text');
export const slugName = z
  .string()
  .max(32)
  .regex(/^[a-z][a-z0-9_-]*$/)
  .refine(isScopeName, 'must be lowercase letters, digits, - or _, starting with a letter');
export const email = z.string().trim().toLowerCase().max(254).regex(EMAIL, 'must look like name@example.com');
export const roleSchema = z.enum(ROLES as unknown as [string, ...string[]]) as z.ZodType<
  'owner' | 'admin' | 'member'
>;

/** Groups a workspace may serve. `admin` and `writes` are opt-in and owner only (ADR-0020, ADR-0021). */
export const SERVABLE_GROUPS = TOOL_GROUPS;
const groupEnum = z.enum(SERVABLE_GROUPS as unknown as [string, ...string[]]);
const toolName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'must be a tool name');
const intFlag = (re: RegExp) => z.string().regex(re, 'must be a whole number').transform(Number);

// ---- paging (a list answers a page when `limit` or `cursor` is given)
export const listQuery = z.strictObject(pageQueryFields);
/** `{ items }`, plus `next` and `prev` cursors when the request asked for a page. */
export const listOf = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), next: pageLinks.next.optional(), prev: pageLinks.prev.optional() });

// ---- errors and shared pieces
export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

// ---- users
export const userView = z.object({
  id: z.string(),
  email: z.string().nullable(),
  name: z.string(),
  role: roleSchema,
  disabled: z.boolean(),
  disabledAt: z.number().nullable(),
  createdAt: z.number(),
});
export const userCreate = z.strictObject({
  name: displayName,
  email: email.nullable().optional(),
  role: roleSchema.default('member'),
});
export const userPatch = z
  .strictObject({
    name: displayName.optional(),
    email: email.nullable().optional(),
    role: roleSchema.optional(),
    disabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'at least one field is required');

// ---- tokens
export const tokenScope = z.enum(TOKEN_SCOPES as unknown as [string, ...string[]]) as z.ZodType<
  'mcp' | 'admin'
>;
export const tokenView = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string(),
  scope: tokenScope.describe('`mcp` for agent configurations, `admin` for the admin API and CLI.'),
  prefix: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
  lastUsedAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
});
export const tokenListView = tokenView.extend({
  userName: z.string(),
  userRole: roleSchema,
});
export const tokenListQuery = z.strictObject({ userId: idParam.optional(), ...pageQueryFields });
export const tokenCreate = z.strictObject({
  name: displayName,
  scope: tokenScope.default('mcp').describe('`admin` is for owners and admins only.'),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});
export const tokenCreated = tokenView.extend({
  token: z.string().describe('The device token. Shown once; it cannot be read again.'),
});

// ---- credentials
export const checkResult = z.object({
  ok: z.boolean(),
  status: z.enum(['unknown', 'ok', 'failed']),
  code: z.string().nullable(),
  message: z.string(),
  checkedAt: z.number(),
  scope: z.string().describe('The scope the check ran against (our own label).'),
  productsVisible: z.number().optional(),
});
export const credentialView = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['storefront-key', 'admin-key-pair']),
  gateway: z
    .enum(['production', 'sandbox'])
    .nullable()
    .describe('The gateway of an `admin-key-pair` (ADR-0020); null for a storefront key.'),
  hint: z.string().describe('The last four characters of the key (the API key, for an admin key pair).'),
  status: z.enum(['unknown', 'ok', 'failed']),
  statusCode: z.string().nullable(),
  checkedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export const credentialWithCheck = credentialView.extend({ check: checkResult.nullable() });

export const keyText = z.string().min(8).max(512).regex(KEY_TEXT, 'must be printable ASCII without spaces');
/** The PEM of an admin private key: shape and importability are checked by the route, with our own messages. */
export const privateKeyText = z.string().min(64).max(16_384);

// ---- scopes
const storefront = z.strictObject({
  url: z.string().min(1).max(200),
  productPath: z.string().min(1).max(200).optional(),
  searchPath: z.string().min(1).max(200).optional(),
  categoryPath: z.string().min(1).max(200).optional(),
});
const environment = z.enum(ENVIRONMENT_TYPES as unknown as [string, ...string[]]) as z.ZodType<
  'production' | 'sandbox'
>;
const code = z.string().min(1).max(64);
const commerceFields = {
  environment: environment.default(SCOPE_DEFAULTS.environment),
  environmentId: z.string().min(8).max(64),
  websiteCode: code.default(SCOPE_DEFAULTS.websiteCode),
  storeCode: code.default(SCOPE_DEFAULTS.storeCode),
  storeViewCode: code.default(SCOPE_DEFAULTS.storeViewCode),
  customerGroup: z.string().min(1).max(40).default(SCOPE_DEFAULTS.customerGroup),
  customerGroupNames: z.record(z.string().max(40), z.string().max(40)).optional(),
  storefront: storefront.optional(),
  /** The Commerce admin base URL the admin tools build deep links from (P7-09); validated by `scopeProblems`. */
  adminUrl: z.string().min(1).max(200).optional(),
};
const commerceScopeOptions = [
  z.strictObject({ api: z.literal('catalog-service'), ...commerceFields }),
  z.strictObject({ api: z.literal('search'), ...commerceFields }),
] as const;
/** The configuration of a personal scope (ADR-0018): Commerce scopes only, because those are the ones with a key. */
export const commerceScopeConfig = z.discriminatedUnion('api', commerceScopeOptions);
export const scopeConfig = z.discriminatedUnion('api', [
  ...commerceScopeOptions,
  z.strictObject({
    api: z.literal('optimizer'),
    environment: environment.default(SCOPE_DEFAULTS.environment),
    region: z
      .string()
      .max(16)
      .default(OPTIMIZER_REGIONS[0] ?? 'na1'),
    tenantId: z.string().min(1).max(64),
    viewId: z.string().min(1).max(128),
    priceBookId: z.string().min(1).max(128).optional(),
    policies: z.record(z.string().max(48), z.string().max(128)).optional(),
    storefront: storefront.optional(),
  }),
]);
export type ScopeConfig = z.infer<typeof scopeConfig>;

export const scopeView = z.object({
  id: z.string(),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  credentialId: z.string().nullable(),
  adminCredentialId: z
    .string()
    .nullable()
    .describe('The `admin-key-pair` credential of this scope (ADR-0020), or null.'),
  adminWrites: z
    .boolean()
    .describe('"Allow writes" on this scope (ADR-0021): owner only, needs an admin credential.'),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export const scopeWithCheck = scopeView.extend({ check: checkResult.nullable() });
export const scopeCreate = z.strictObject({
  name: slugName,
  config: scopeConfig,
  credentialId: idParam.nullable().optional(),
});
export const scopePatch = z
  .strictObject({
    config: scopeConfig.optional(),
    credentialId: idParam.nullable().optional(),
    adminWrites: z.boolean().optional().describe('Owner only (ADR-0021).'),
  })
  .refine((v) => Object.keys(v).length > 0, 'at least one field is required');

// ---- credential create / key / test bodies
/** Where a credential check runs: an existing scope (by name) or a scope configuration given inline (not stored). */
export const probeTarget = z
  .strictObject({ scope: slugName.optional(), config: scopeConfig.optional() })
  .refine((v) => !(v.scope !== undefined && v.config !== undefined), 'give either scope or config, not both');
export const credentialCreate = z.strictObject({
  name: slugName,
  key: keyText,
  probe: probeTarget.optional(),
});
export const credentialKeyBody = z.strictObject({ key: keyText, probe: probeTarget.optional() });
export const credentialTestBody = probeTarget.optional();

// ---- admin key pairs (ADR-0020): owner only
const adminGateway = z.enum(['production', 'sandbox']);
/** Where an admin check runs: an existing scope, by name (the probe needs its data space and store codes). */
export const adminProbeTarget = z.strictObject({ scope: slugName });
export const adminCredentialCreate = z.strictObject({
  name: slugName,
  apiKey: keyText.describe('The Services Connector API key.'),
  privateKey: privateKeyText.describe(
    'The RSA private key as a PKCS#8 PEM (`BEGIN PRIVATE KEY`). Never returned.',
  ),
  gateway: adminGateway.default('production').describe('Which gateway this key pair belongs to.'),
  probe: adminProbeTarget.optional(),
});
export const adminCredentialKeyBody = z.strictObject({
  apiKey: keyText,
  privateKey: privateKeyText,
  gateway: adminGateway.optional().describe('Default: unchanged.'),
  probe: adminProbeTarget.optional(),
});
export const adminCredentialTestBody = adminProbeTarget.optional();
export const scopeAdminBody = z.strictObject({ credentialId: idParam });

// ---- workspaces
export const writePolicy = z.enum(['off', 'requester', 'requester-prompt', 'second-person']);
export const workspaceView = z.object({
  id: z.string(),
  name: z.string(),
  mode: z.enum(['stored', 'pass-through']),
  groups: z.array(z.string()),
  tools: z.array(z.string()).nullable(),
  callBudget: z.number(),
  dailyQuota: z.number().nullable(),
  defaultScope: z.string().nullable(),
  memberScopes: z
    .boolean()
    .describe('Members may add personal scopes with their own keys to this workspace (ADR-0018).'),
  writePolicy: writePolicy.describe('Who approves writes (ADR-0021); `off` writes nothing.'),
  disabled: z.boolean(),
  disabledAt: z.number().nullable(),
  scopes: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export const workspaceFields = {
  mode: z.enum(['stored', 'pass-through']),
  groups: z.array(groupEnum).min(1).max(SERVABLE_GROUPS.length),
  tools: z.array(toolName).min(1).max(100).nullable(),
  callBudget: z.number().int().min(1).max(HARD_LIMITS.callBudget),
  dailyQuota: z.number().int().min(1).max(100_000_000).nullable(),
  defaultScope: slugName.nullable(),
  memberScopes: z.boolean().describe('Only for a `stored` workspace.'),
};
export const workspaceCreate = z.strictObject({
  name: slugName,
  mode: workspaceFields.mode.default('stored'),
  groups: workspaceFields.groups.default(['core', 'search', 'catalog', 'diagnostics']),
  tools: workspaceFields.tools.default(null),
  callBudget: workspaceFields.callBudget.default(DEFAULT_LIMITS.callBudget),
  dailyQuota: workspaceFields.dailyQuota.default(null),
  defaultScope: workspaceFields.defaultScope.default(null),
  memberScopes: workspaceFields.memberScopes.default(false),
  scopes: z.array(slugName).max(100).default([]),
});
export const workspacePatch = z
  .strictObject({
    mode: workspaceFields.mode.optional(),
    groups: workspaceFields.groups.optional(),
    tools: workspaceFields.tools.optional(),
    callBudget: workspaceFields.callBudget.optional(),
    dailyQuota: workspaceFields.dailyQuota.optional(),
    defaultScope: workspaceFields.defaultScope.optional(),
    memberScopes: workspaceFields.memberScopes.optional(),
    writePolicy: writePolicy.optional().describe('Owner only (ADR-0021); only for a `stored` workspace.'),
    disabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'at least one field is required');
export const workspaceScopesBody = z.strictObject({ scopes: z.array(slugName).max(100) });

// ---- grants
export const grantView = z.object({
  id: z.string(),
  workspaceId: z.string(),
  userId: z.string(),
  scopes: z.array(z.string()).nullable(),
  groups: z.array(z.string()).nullable(),
  tools: z.array(z.string()).nullable(),
  callBudget: z.number().nullable(),
  dailyQuota: z.number().nullable().describe('Upstream requests per UTC day for this grant (ADR-0026).'),
  createdAt: z.number(),
});
export const grantNarrowing = {
  scopes: z.array(slugName).max(100).nullable(),
  groups: z.array(groupEnum).min(1).max(SERVABLE_GROUPS.length).nullable(),
  tools: z.array(toolName).min(1).max(100).nullable(),
  callBudget: z.number().int().min(1).max(HARD_LIMITS.callBudget).nullable(),
};
export const grantCreate = z.strictObject({
  workspaceId: idParam,
  userId: idParam,
  scopes: grantNarrowing.scopes.default(null),
  groups: grantNarrowing.groups.default(null),
  tools: grantNarrowing.tools.default(null),
  callBudget: grantNarrowing.callBudget.default(null),
  dailyQuota: workspaceFields.dailyQuota.default(null),
});
export const grantPatch = z
  .strictObject({
    scopes: grantNarrowing.scopes.optional(),
    groups: grantNarrowing.groups.optional(),
    tools: grantNarrowing.tools.optional(),
    callBudget: grantNarrowing.callBudget.optional(),
    dailyQuota: workspaceFields.dailyQuota.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'at least one field is required');
/** Names are present in pages (`limit`/`cursor`) and left out of the full list. */
export const grantListView = grantView.extend({
  userName: z.string().optional(),
  workspaceName: z.string().optional(),
});
export const grantQuery = z.strictObject({
  workspaceId: idParam.optional(),
  userId: idParam.optional(),
  ...pageQueryFields,
});

// ---- audit
export const auditView = z.object({
  id: z.number(),
  at: z.number(),
  requestId: z.string(),
  userId: z.string().nullable(),
  tokenId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  scopes: z.array(z.string()),
  action: z.enum(['tool', 'admin', 'auth']),
  name: z.string(),
  target: z.string().nullable(),
  argNames: z.array(z.string()),
  upstreamRequests: z.number(),
  durationMs: z.number(),
  outcome: z.string(),
  keyFingerprint: z.string().nullable(),
  sessionId: z.string().nullable().describe('The panel session that made the request, if any.'),
});
export const auditQuery = z
  .strictObject({
    userId: idParam.optional(),
    workspaceId: idParam.optional(),
    action: z.enum(['tool', 'admin', 'auth']).optional(),
    name: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{1,100}$/, 'must be a tool or action name')
      .optional()
      .describe('Exact tool name (for action=tool) or admin action name.'),
    namePrefix: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{1,99}$/, 'must be the start of a tool or action name')
      .optional()
      .describe('Names that start with this, for example `oauth.` for every OAuth action. Not with `name`.'),
    outcome: z
      .string()
      .regex(/^(ok|LB_[A-Z0-9_]{1,60})$/, 'must be ok or an LB_* error code')
      .optional(),
    errorsOnly: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional()
      .describe('true: only rows whose outcome is not ok.'),
    since: intFlag(/^\d{1,16}$/).optional(),
    until: intFlag(/^\d{1,16}$/).optional(),
    beforeId: intFlag(/^\d{1,16}$/).optional(),
    limit: intFlag(/^\d{1,4}$/).optional(),
  })
  .refine((q) => q.name === undefined || q.namePrefix === undefined, 'give name or namePrefix, not both');
export const auditPage = z.object({
  items: z.array(auditView),
  nextBeforeId: z.number().nullable().describe('Pass as beforeId to read the next (older) page.'),
});

// ---- changes (ADR-0021)
const changeStatus = z.enum(['pending', 'applying', 'applied', 'failed', 'unknown', 'rejected', 'expired']);
export const changeView = z.object({
  id: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  scopeName: z.string(),
  storeView: z.string(),
  tool: z.string(),
  title: z.string().describe('Our own words.'),
  item: z.string().describe('What identifies the item. Store text: untrusted, escape it.'),
  live: z.boolean().describe('Shoppers see it as soon as it is approved.'),
  status: changeStatus,
  warnings: z.array(z.string()),
  diff: z
    .array(z.object({ field: z.string(), before: z.string(), after: z.string() }))
    .describe('Every difference. `before` and `after` are store text: untrusted.'),
  unchanged: z
    .array(z.object({ field: z.string(), value: z.string() }))
    .describe('The fields a change of an existing item leaves as they are. Store text: untrusted.'),
  preview: z
    .object({
      title: z.string(),
      columns: z.array(z.string()),
      rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
    })
    .nullable()
    .describe('Extra rows, such as the results a rule would move. Store text: untrusted.'),
  requesterId: z.string(),
  requesterName: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
  decidedByName: z.string().nullable(),
  decidedAt: z.number().nullable(),
  via: z.enum(['elicitation', 'page']).nullable(),
  finishedAt: z.number().nullable(),
  outcome: z.string().nullable().describe('`ok` or an `LB_*` code.'),
  undoOf: z.string().nullable(),
  canApprove: z.boolean(),
  canReject: z.boolean(),
  blockedReason: z
    .enum(['status', 'expired', 'session', 'scope-moved', 'second-person', 'access'])
    .nullable(),
});
export const changeQuery = z.strictObject({ workspaceId: idParam.optional(), ...pageQueryFields });
export const changeApproved = z.object({
  change: changeView,
  status: z.enum(['applied', 'failed', 'unknown']),
  outcome: z.string(),
});

// ---- usage
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const usageQuery = z.strictObject({
  workspace: idParam.optional().describe('One workspace; all workspaces when left out.'),
  from: z
    .string()
    .regex(DAY, 'must be YYYY-MM-DD')
    .optional()
    .describe('First day (UTC). Default: 29 days before `to`.'),
  to: z
    .string()
    .regex(DAY, 'must be YYYY-MM-DD')
    .optional()
    .describe('Last day (UTC), inclusive. Default: today.'),
});
export const usageView = z.object({
  workspaceId: z.string(),
  day: z.string().describe('YYYY-MM-DD, UTC.'),
  calls: z.number(),
  upstreamRequests: z.number(),
});
export const usagePage = z.object({
  from: z.string(),
  to: z.string(),
  items: z.array(usageView).describe('Days without calls are left out.'),
});
export const toolUsageView = usageView.extend({ tool: z.string() });
export const userUsageView = usageView.extend({ userId: z.string(), userName: z.string() });
export const userUsagePage = z.object({
  from: z.string(),
  to: z.string(),
  items: z.array(userUsageView).describe('Days without calls are left out.'),
});
export const myUsagePage = z.object({
  from: z.string(),
  to: z.string(),
  workspaces: z.array(
    z.object({
      workspace: z.string(),
      dailyQuota: z.number().nullable().describe('The daily quota of your grant.'),
      workspaceDailyQuota: z.number().nullable(),
      usedToday: z.number().describe('Your upstream requests today (UTC).'),
    }),
  ),
  items: z
    .array(
      z.object({ workspace: z.string(), day: z.string(), calls: z.number(), upstreamRequests: z.number() }),
    )
    .describe('Your own calls per workspace and day. Days without calls are left out.'),
});
export const toolUsagePage = z.object({
  from: z.string(),
  to: z.string(),
  items: z.array(toolUsageView),
});

// ---- /me
export const meView = z.object({
  user: userView,
  token: z
    .object({
      id: z.string(),
      prefix: z.string(),
      name: z.string(),
      scope: tokenScope,
      expiresAt: z.number(),
    })
    .nullable()
    .describe('The device token of the request; null for a panel session.'),
  session: z
    .object({
      id: z.string(),
      provider: z.string(),
      createdAt: z.number(),
      authAt: z.number(),
      expiresAt: z.number(),
      recentAuth: z.boolean().describe('True while the last authentication is within the last 10 minutes.'),
    })
    .nullable()
    .describe('The panel session of the request; null for a device token.'),
  workspaces: z.array(z.string()).describe('Names of the workspaces the user holds a grant on.'),
});
export const meTokenCreate = z.strictObject({
  name: displayName,
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

// ---- personal scopes and self-service (ADR-0018)
/** Most personal scopes one user may hold. */
export const MAX_MEMBER_SCOPES_PER_USER = 10;
export const memberScopeView = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  hint: z.string().describe('The last four characters of the key.'),
  status: z.enum(['unknown', 'ok', 'failed']),
  statusCode: z.string().nullable(),
  checkedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export const memberScopeWithCheck = memberScopeView.extend({ check: checkResult.nullable() });
export const memberScopeCreate = z.strictObject({
  name: slugName,
  config: commerceScopeConfig,
  key: keyText,
});
export const memberScopePatch = z.strictObject({ config: commerceScopeConfig });
export const memberScopeKeyBody = z.strictObject({ key: keyText });
export const myGrantView = z.object({
  workspace: z.string(),
  mode: z.enum(['stored', 'pass-through']),
  available: z
    .boolean()
    .describe('False when the workspace is disabled or nothing is left to serve after the narrowing.'),
  groups: z.array(z.string()),
  tools: z.array(z.string()),
  hiddenByBudget: z.array(z.string()),
  callBudget: z.number().nullable(),
  dailyQuota: z.number().nullable(),
  scopes: z.array(z.string()).describe('The workspace scopes you may use, after your grant.'),
  defaultScope: z.string().nullable(),
  memberScopes: z.boolean().describe('The workspace allows personal scopes.'),
  personalScopes: z.array(z.string()).describe('Your personal scopes offered in this workspace.'),
  skippedPersonal: z
    .array(z.string())
    .describe('Your personal scopes left out here because a workspace scope has the same name.'),
  mcpPath: z.string().describe('Append to the public URL of the server: `/mcp/{workspace}`.'),
});

// ---- sessions, identities, setup codes (ADR-0017)
export const sessionView = z.object({
  id: z.string(),
  userId: z.string(),
  provider: z.string().describe('`google`, `github`, `cf-access`, `oidc` or `token`.'),
  createdAt: z.number(),
  lastSeenAt: z.number(),
  authAt: z.number().describe('The last real authentication (sign-in or re-authentication).'),
  expiresAt: z.number(),
  current: z.boolean().describe('True for the session that made this request.'),
});
export const sessionQuery = z.strictObject({
  limit: intFlag(/^\d{1,3}$/).optional(),
  cursor: z.string().max(200).optional().describe('Opaque; pass `nextCursor` of the previous page.'),
});
export const sessionPage = z.object({
  items: z.array(sessionView),
  nextCursor: z.string().nullable().describe('Pass as `cursor` to read the next (older) page.'),
});
export const identityView = z.object({
  id: z.string(),
  userId: z.string(),
  provider: z.string(),
  createdAt: z.number(),
});
export const setupCodeCreate = z.strictObject({
  userId: idParam
    .nullable()
    .optional()
    .describe(
      'The owner or admin the code binds. Omit for the first owner or the only owner without an identity.',
    ),
  minutes: z.number().int().min(5).max(120).optional().describe('Lifetime in minutes. Default 30.'),
});
export const setupCodeCreated = z.object({
  id: z.string(),
  code: z.string().describe('The setup code. Shown once; it cannot be read again.'),
  expiresAt: z.number(),
  userId: z.string().nullable(),
});

// ---- OAuth connected apps and clients (ADR-0019)
const OAUTH_REASONS = [
  'replaced',
  'user',
  'admin',
  'client',
  'code-reuse',
  'refresh-reuse',
  'user-disabled',
  'privileged-grant',
] as const;
export const connectionView = z.object({
  id: z.string(),
  userId: z.string(),
  userName: z.string(),
  userRole: roleSchema,
  clientId: z.string().describe('The client metadata document URL, or `lbc_…` for a registered client.'),
  clientKind: z.enum(['cimd', 'dcr']),
  clientName: z
    .string()
    .nullable()
    .describe("The client's own name at consent time. Untrusted text: escape it wherever it is shown."),
  workspaceId: z.string(),
  workspaceName: z.string(),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  expiresAt: z.number().describe('The absolute end (90 days after consent); a refresh never extends it.'),
  revokedAt: z.number().nullable(),
  revokedReason: z.enum(OAUTH_REASONS).nullable(),
});
const connectionState = z
  .enum(['live', 'all'])
  .optional()
  .describe('`live` (default): unrevoked and unexpired; `all`: revoked and expired ones too.');
export const myConnectionQuery = z.strictObject({ state: connectionState, ...pageQueryFields });
export const connectionQuery = z.strictObject({
  userId: idParam.optional(),
  state: connectionState,
  ...pageQueryFields,
});
export const oauthClientView = z.object({
  id: z.string(),
  kind: z.enum(['cimd', 'dcr']).describe('`cimd`: a client metadata document URL; `dcr`: registered here.'),
  name: z.string().nullable().describe("The client's own name. Untrusted text."),
  redirectUris: z.array(z.string()),
  authMethod: z.enum(['none', 'client_secret_basic', 'client_secret_post']),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastUsedAt: z.number().nullable(),
  liveConnections: z.number(),
  approvedAt: z
    .number()
    .nullable()
    .describe(
      'A registered client: when an owner approved it. Null for a client metadata document (none needed).',
    ),
  pending: z.boolean().describe('A registered client nobody approved yet: no one can connect it.'),
});
/** A client id: a CIMD URL (printable ASCII, at most 512) or `lbc_…`. */
export const clientIdText = z.string().regex(/^[\x21-\x7e]{1,512}$/, 'must be an OAuth client id');
export const oauthClientQuery = z.strictObject({
  kind: z.enum(['cimd', 'dcr']).optional(),
  state: z.enum(['pending']).optional().describe('`pending`: only registered clients awaiting approval.'),
  limit: pageQueryFields.limit,
  cursor: z.string().max(800).optional().describe('Opaque; pass `next` or `prev` of a previous page.'),
});
export const oauthClientDelete = z.strictObject({ id: clientIdText });
export const oauthSettingsView = z.object({
  enabled: z.boolean().describe('`LB_OAUTH`: read-only, set in the configuration.'),
  metadataHosts: z
    .union([z.literal('any'), z.array(z.string())])
    .describe('`LB_OAUTH_CLIENT_METADATA_HOSTS`: read-only. Empty: client metadata documents are off.'),
  dcr: z.boolean().describe('Dynamic client registration (`/oauth/register`) is open.'),
  pendingClients: z.number().describe("Registered clients awaiting an owner's approval."),
});
export const oauthSettingsUpdate = z.strictObject({
  dcr: z.boolean().describe('Open (true) or close (false) dynamic client registration.'),
});

export const idParams = z.object({ id: idParam });
export const none = z.object({});

// ---- bootstrap (ADR-0016): not behind a bearer token; the secret of the host is the credential
export const bootstrapOwner = z.strictObject({
  name: displayName,
  email: email.nullable().optional(),
  workspace: slugName.optional().describe('The first workspace. Default `default`.'),
});
export const bootstrapBody = z.union([
  z.strictObject({ owner: bootstrapOwner }),
  z
    .strictObject({ import: z.unknown() })
    .describe(
      'A transfer bundle from `livesearch-bridge admin export`; send the transfer key in header `LB-Transfer-Key`.',
    ),
]);
const bootstrapToken = z.object({
  id: z.string(),
  prefix: z.string(),
  scope: tokenScope,
  expiresAt: z.number(),
  token: z.string().describe('The device token. Shown once; it cannot be read again.'),
});
export const bootstrapImportResult = z.object({
  imported: z.object({
    users: z.number(),
    credentials: z.number(),
    scopes: z.number(),
    personalScopes: z.number(),
    workspaces: z.number(),
    grants: z.number(),
    tokens: z.number(),
    identities: z.number(),
  }),
  sealedUnder: z
    .string()
    .describe('Key id (8 hex characters) of the master key the credentials are sealed under.'),
  writesTurnedOff: z
    .object({ workspaces: z.number(), scopes: z.number() })
    .optional()
    .describe('The bundle allowed writes (ADR-0021); an import never does. The owner sets them again.'),
});
export const bootstrapResult = z.object({
  user: z.object({ id: z.string(), name: z.string(), email: z.string().nullable(), role: roleSchema }),
  workspace: z.object({ id: z.string(), name: z.string() }),
  adminToken: bootstrapToken,
  mcpToken: bootstrapToken,
  setupCode: z
    .object({
      code: z
        .string()
        .describe(
          'A one-time code that binds a sign-in identity to the new owner at `/auth/setup`. Shown once.',
        ),
      expiresAt: z.number(),
    })
    .nullable(),
});
