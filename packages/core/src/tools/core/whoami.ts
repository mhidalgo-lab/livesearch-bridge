// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { isLbError } from '../../errors.ts';
import { endpointFor, optimizerEndpoint } from '../../livesearch/endpoints.ts';
import {
  type CommerceScope,
  customerGroupHash,
  describeScope,
  groupLabel,
  groupName,
  type StoreScope,
} from '../../livesearch/scope.ts';
import { matched } from '../../livesearch/search-read.ts';
import {
  DEFAULT_CATEGORY_PATH,
  DEFAULT_PRODUCT_PATH,
  DEFAULT_SEARCH_PATH,
} from '../../livesearch/storefront.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { VERSION } from '../../version.ts';
import { scopeArg } from '../common.ts';
import { probe } from '../probe.ts';

const input = z.object({
  scope: scopeArg,
  probe: z.boolean().default(true).describe('Send one minimal search to check the scope works.'),
});

export const whoami: ToolDefinition = defineTool({
  name: 'whoami',
  title: 'Check connection and scope',
  description:
    'Show which Live Search data space, endpoint, website, store, store view and customer group this server searches as, the configured scopes and tools, and check the connection with one minimal search. Use it to check the API key and configuration, to look up a scope or customer group by name, when results look wrong, or when a call fails with an authentication error. Other tools do not need it first. Not paged.',
  kind: 'read',
  group: 'core',
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = ctx.scopes.get(args.scope);
    const config = {
      ...describeScope(scope),
      // On the team server the key is a shared stored credential: members see that one is set, never its hint.
      ...(ctx.tenant === undefined || scope.api === 'optimizer' || scope.apiKey === undefined
        ? {}
        : { apiKey: 'set (not shown)' }),
      ...(scope.api === 'optimizer' ? {} : await groupSettings(scope)),
      ...(scope.api === 'optimizer' || scope.adminUrl === undefined ? {} : { adminUrl: scope.adminUrl }),
      ...storefrontSettings(scope),
      endpoint:
        ctx.endpointOverride ??
        (scope.api === 'optimizer'
          ? optimizerEndpoint(scope.region, scope.environment, scope.tenantId)
          : endpointFor(scope.api, scope.environment)),
    };
    const notes: string[] = [];
    let check: Record<string, unknown> = { status: 'skipped' };
    if (args.probe) {
      try {
        // Never from the cache: the point is to reach Live Search now.
        const p = await probe(ctx, scope, '', [], 1, { cache: false });
        check =
          matched(p) === undefined
            ? { status: 'incomplete' }
            : { status: 'ok', ...(p.total === undefined ? {} : { productsVisible: p.total }) };
        if (check['status'] === 'incomplete')
          notes.push(
            'Live Search answered without a usable result, so this does not show whether the scope sees products. Try again shortly.',
          );
        if (p.total === 0) {
          notes.push(
            'The connection works but this scope sees no products. Check the store and store view codes (the store code is the store group code, not the view code), and that catalog data has been synced to this data space.',
          );
        }
      } catch (error) {
        check = { status: 'failed', code: isLbError(error) ? error.code : 'LB_INTERNAL' };
        if (isLbError(error) && error.hint) notes.push(error.hint);
      }
    }
    const scopes = await Promise.all(
      ctx.scopes.names().map(async (name) => {
        const s = ctx.scopes.get(name);
        return {
          name,
          environment: s.environment,
          api: s.api,
          ...(s.api === 'optimizer'
            ? { viewId: s.viewId, customerGroupLabel: 'n/a (catalog view)' }
            : {
                storeViewCode: s.storeViewCode,
                customerGroup: s.customerGroup,
                customerGroupLabel: await groupLabel(s, s.customerGroup),
              }),
          admin:
            s.api === 'optimizer'
              ? 'n/a (catalog view)'
              : s.admin === undefined
                ? 'not set'
                : `set (${s.admin.gateway} gateway${s.admin.writes === true ? ', writes allowed' : ''})`,
          ...(s.storefront === undefined ? {} : { storefront: s.storefront.url }),
          default: name === ctx.scopes.defaultName,
        };
      }),
    );
    const tenant = ctx.tenant;
    const hidden = ctx.hiddenByBudget ?? [];
    if (hidden.length > 0) {
      notes.push(
        `Not offered because one call may spend at most ${ctx.budget.limit} upstream requests (their declared cost is higher): ${hidden.join(', ')}. The operator can raise the call budget (LB_CALL_BUDGET, or the workspace setting) up to what the server or plan allows.`,
      );
    }
    const noAdmin = ctx.hiddenWithoutAdmin ?? [];
    if (noAdmin.length > 0) {
      notes.push(
        `Not offered because no scope has an admin credential: ${noAdmin.join(', ')}. The admin tools read search configuration (synonyms, rules, facets, analytics) with the project's Services Connector key pair: set LB_ADMIN_API_KEY, LB_ADMIN_PRIVATE_KEY_FILE and LB_ADMIN_GATEWAY (or admin: in the configuration file), or on the team server ask an owner to attach an admin key pair to a scope.`,
      );
    }
    const rows = [
      ...Object.entries(config),
      ...(tenant === undefined
        ? []
        : [
            ['workspace', tenant.workspace],
            ['callBudget', String(tenant.callBudget)],
            ['dailyQuota', tenant.dailyQuota === null ? 'none' : String(tenant.dailyQuota)],
            ['usedToday', String(tenant.usedToday)],
            ['grantDailyQuota', tenant.grantDailyQuota == null ? 'none' : String(tenant.grantDailyQuota)],
            ['grantUsedToday', String(tenant.grantUsedToday ?? 0)],
          ]),
      ...(hidden.length === 0 ? [] : [['hiddenByBudget', hidden.join(', ')]]),
      ...(noAdmin.length === 0 ? [] : [['hiddenWithoutAdmin', noAdmin.join(', ')]]),
    ].map(([setting, value]) => ({ setting, value }));
    return shapeResult(ctx, {
      summary: `livesearch-bridge ${VERSION}: scope "${scope.name}" (${scope.environment}, ${scope.api}); connection check ${String(check['status'])}.`,
      notes: [...notes, 'Unofficial project, not affiliated with or endorsed by Adobe.'],
      // Configuration is ours, not upstream text; the table goes through the same shaper all the same.
      blocks: [
        { source: 'configuration', rows, columns: ['setting', 'value'] },
        {
          source: 'scopes',
          rows: scopes,
          columns: [
            'name',
            'environment',
            'api',
            'storeViewCode',
            'viewId',
            'customerGroupLabel',
            'admin',
            'storefront',
            'default',
          ],
        },
      ],
      structured: {
        version: VERSION,
        scope: config,
        scopes,
        check,
        tools: ctx.grantedTools,
        callBudget: ctx.budget.limit,
        hiddenByBudget: hidden,
        hiddenWithoutAdmin: noAdmin,
        ...(tenant === undefined ? {} : { workspace: tenant }),
      },
    });
  },
});

async function groupSettings(scope: CommerceScope): Promise<Record<string, string>> {
  const name = await groupName(scope, scope.customerGroup);
  return {
    ...(name === undefined ? {} : { customerGroupName: name }),
    customerGroupHash: await customerGroupHash(scope.customerGroup),
  };
}

/** Storefront link settings of a scope (our configuration; shown so a wrong URL or pattern is easy to spot). */
function storefrontSettings(scope: StoreScope): Record<string, string> {
  const sf = scope.storefront;
  if (sf === undefined) return {};
  return {
    storefrontUrl: sf.url,
    storefrontProductPath: sf.productPath ?? DEFAULT_PRODUCT_PATH,
    storefrontSearchPath: sf.searchPath ?? DEFAULT_SEARCH_PATH,
    storefrontCategoryPath: sf.categoryPath ?? DEFAULT_CATEGORY_PATH,
  };
}
