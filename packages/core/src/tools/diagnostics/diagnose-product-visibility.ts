// SPDX-License-Identifier: Apache-2.0
// "Why doesn't SKU X show up?" One bounded sequence of cheap probes, each a yes/no question asked of the search
// service in the caller's scope. A check that could not be asked is "unknown", never a guess.
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, isLbError } from '../../errors.ts';
import type { SearchClauseInput } from '../../livesearch/documents.ts';
import { VISIBILITY } from '../../livesearch/filters.ts';
import {
  type CommerceScope,
  describeScope,
  groupLabel,
  NOT_LOGGED_IN_GROUP,
  withCustomerGroup,
} from '../../livesearch/scope.ts';
import { INCOMPLETE_ANSWER, matched, rankIn } from '../../livesearch/search-read.ts';
import { productLink } from '../../livesearch/storefront.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { adminReadAllowed } from '../admin/gate.ts';
import { readRulesForSku } from '../admin/rules-for-sku.ts';
import {
  categoryPathArg,
  customerGroupArg,
  pageLinks,
  resolveCommerceScope,
  scopeArg,
  skuArg,
  withCategoryFilter,
} from '../common.ts';
import { type ProbeResult, probe } from '../probe.ts';

type Status = 'pass' | 'fail' | 'unknown' | 'skipped';

interface Check {
  readonly check: string;
  readonly status: Status;
  readonly detail: string;
}

/** Ranks looked at when finding the SKU's position for a phrase. */
const RANK_WINDOW = 100;

const input = z.object({
  sku: skuArg,
  phrase: z.string().max(256).optional().describe('The search phrase the product should appear for.'),
  category_path: categoryPathArg,
  scope: scopeArg,
  customer_group: customerGroupArg,
});

export const diagnoseProductVisibility: ToolDefinition = defineTool({
  name: 'diagnose_product_visibility',
  title: 'Diagnose product visibility',
  description:
    "Explain why a SKU is missing, hidden, doesn't show up or cannot be found in Live Search for a guest or customer group in a scope: checks that it is indexed, its visibility for search and catalog, stock, category membership, whether the phrase matches it and at what rank, and its price for the group. Returns a check-by-check verdict. Use search_products to see a full result list. Not paged. Cold call: up to 10 Live Search requests. The 10th reads list_merchandising_rules data, only for the admin group.",
  kind: 'read',
  group: 'diagnostics',
  // Up to seven probes, attribute-free; plus the category tree when cold and category_path is given (9 without the
  // admin tier); plus one admin request for the merchandising rules when the caller holds the admin group (ADR-0020).
  cost: 10,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveCommerceScope(ctx, args, 'diagnose_product_visibility');
    const checks: Check[] = [];
    // Resolved first: an ambiguous or unknown category name is an input problem, not a failed check.
    const category = await withCategoryFilter(ctx, scope, args.category_path, []);
    const sku: SearchClauseInput = { attribute: 'sku', eq: args.sku };

    const ask = async <T>(fn: () => Promise<T>): Promise<T | { error: string }> => {
      try {
        return await fn();
      } catch (error) {
        if (isLbError(error) && error.code === ErrorCode.BudgetExhausted) throw error;
        return { error: isLbError(error) ? error.code : ErrorCode.Internal };
      }
    };
    /** A search for presence: an answer that proves neither is an unknown check, like a failed request. */
    const present = (
      ...call: Parameters<typeof probe>
    ): Promise<{ error: string } | (ProbeResult & { ok: boolean })> =>
      ask(async () => {
        const read = await probe(...call);
        const ok = matched(read);
        return ok === undefined ? { error: INCOMPLETE_ANSWER } : { ...read, ok };
      });
    const unknown = (check: string, r: { error: string }) =>
      checks.push({ check, status: 'unknown', detail: `could not be checked (${r.error})` });

    // 1. Indexed for this scope and group?
    const exists = await present(ctx, scope, '', [sku]);
    if ('error' in exists) {
      unknown('indexed in this scope', exists);
      return finish(ctx, scope, args.sku, checks, category.notes, category);
    }
    const found = exists.ok;
    checks.push({
      check: 'indexed in this scope',
      status: found ? 'pass' : 'fail',
      detail: found
        ? 'the SKU is in the search index for this scope and customer group'
        : 'no product with this exact SKU for this scope and customer group',
    });
    if (!found) {
      if (scope.customerGroup !== NOT_LOGGED_IN_GROUP) {
        const guest = withCustomerGroup(scope, NOT_LOGGED_IN_GROUP);
        const asGuest = await present(ctx, guest, '', [sku]);
        if ('error' in asGuest) unknown('indexed for guests (group 0)', asGuest);
        else {
          const guestFound = asGuest.ok;
          checks.push({
            check: 'indexed for guests (group 0)',
            status: guestFound ? 'pass' : 'fail',
            detail: guestFound
              ? 'visible to guests but not to this customer group: look at per-group product permissions, shared catalogs or category permissions'
              : 'not visible to guests either',
          });
        }
      }
      return finish(
        ctx,
        scope,
        args.sku,
        checks,
        [
          ...category.notes,
          'Likely causes when a SKU is not indexed: the SKU is misspelled (matching is exact); the product is disabled, or not assigned to this website; catalog data has not been synced yet (check the commerce data export and its cron jobs); the store or store view code of this scope is wrong; or the product is hidden for this customer group.',
        ],
        category,
      );
    }

    // 2. Price for the group.
    checks.push({
      check: 'price for this customer group',
      status: exists.firstPrice === undefined ? 'unknown' : 'pass',
      detail:
        exists.firstPrice === undefined ? 'no final price came back' : `final price ${exists.firstPrice}`,
    });

    // 3. Visibility.
    const searchVis = await present(ctx, scope, '', [
      sku,
      { attribute: 'visibility', in: VISIBILITY.search },
    ]);
    if ('error' in searchVis) unknown('visible in search', searchVis);
    else {
      const ok = searchVis.ok;
      checks.push({
        check: 'visible in search',
        status: ok ? 'pass' : 'fail',
        detail: ok
          ? 'visibility includes Search'
          : 'visibility does not include Search: the product cannot appear for a phrase',
      });
    }
    const catalogVis = await present(ctx, scope, '', [
      sku,
      { attribute: 'visibility', in: VISIBILITY.catalog },
    ]);
    if ('error' in catalogVis) unknown('visible in catalog', catalogVis);
    else {
      const ok = catalogVis.ok;
      checks.push({
        check: 'visible in catalog',
        status: ok ? 'pass' : 'fail',
        detail: ok
          ? 'visibility includes Catalog'
          : 'visibility does not include Catalog: the product cannot appear on category pages',
      });
    }

    // 4. Stock.
    const stock = await present(ctx, scope, '', [sku, { attribute: 'inStock', eq: 'true' }]);
    if ('error' in stock) unknown('in stock', stock);
    else {
      const ok = stock.ok;
      checks.push({
        check: 'in stock',
        status: ok ? 'pass' : 'fail',
        detail: ok
          ? 'in stock'
          : 'out of stock: storefronts that hide out-of-stock products will not show it',
      });
    }

    // 5. Category.
    if (args.category_path === undefined) {
      checks.push({ check: 'in category', status: 'skipped', detail: 'no category_path given' });
    } else {
      const path = category.path ?? args.category_path;
      const inCat = await present(ctx, scope, '', [sku, { attribute: 'categoryPath', eq: path }]);
      if ('error' in inCat) unknown('in category', inCat);
      else {
        const ok = inCat.ok;
        checks.push({
          check: 'in category',
          status: ok ? 'pass' : 'fail',
          detail: ok
            ? 'assigned to the category path'
            : 'not found under this category path (paths are URL paths such as men/tops, not ids)',
        });
      }
    }

    // 6. Phrase match and rank.
    if (args.phrase === undefined) {
      checks.push({ check: 'matches phrase', status: 'skipped', detail: 'no phrase given' });
    } else {
      const phrase = args.phrase;
      const match = await present(ctx, scope, phrase, [sku]);
      if ('error' in match) unknown('matches phrase', match);
      else {
        const ok = match.ok;
        checks.push({
          check: 'matches phrase',
          status: ok ? 'pass' : 'fail',
          detail: ok
            ? 'the phrase matches the product'
            : 'the phrase does not match: the words are not in searchable attributes, or a synonym or rule is missing',
        });
        if (ok) {
          const ranked = await ask(() => probe(ctx, scope, phrase, [], RANK_WINDOW));
          const at = 'error' in ranked ? undefined : rankIn(ranked, args.sku);
          if ('error' in ranked) unknown('rank for phrase', ranked);
          else if (at === undefined) unknown('rank for phrase', { error: INCOMPLETE_ANSWER });
          else {
            checks.push({
              check: 'rank for phrase',
              status: at !== null ? 'pass' : 'fail',
              detail:
                at !== null
                  ? `position ${at} of ${ranked.total ?? '?'}`
                  : `matches but is not in the first ${RANK_WINDOW} of ${ranked.total ?? '?'} results: relevance or a merchandising rule pushes it down`,
            });
          }
        }
      }
    }
    // 7. Merchandising rules, only for a caller who holds the admin group on a scope with an admin credential.
    const adminNotes: string[] = [];
    if (adminReadAllowed(ctx, scope, 'list_merchandising_rules')) {
      const rules = await ask(() => readRulesForSku(ctx, scope, args.sku, args.phrase));
      if ('error' in rules) {
        unknown('merchandising rule hides or buries it', rules);
      } else {
        const forPhrase = args.phrase === undefined ? 'every phrase' : 'this phrase';
        const hiding = rules.hits.filter((h) => h.action === 'HIDE' || h.action === 'BURY');
        const lifting = rules.hits.filter((h) => h.action === 'PIN' || h.action === 'BOOST');
        const maybeHiding = rules.uncertain.filter((h) => h.action === 'HIDE' || h.action === 'BURY');
        const maybeLifting = rules.uncertain.filter((h) => h.action === 'PIN' || h.action === 'BOOST');
        const describe = (hits: ReadonlyArray<{ rule: string; action: string; slot: number | null }>) =>
          hits
            .map((h) => `rule "${h.rule}" ${h.action}${h.slot === null ? '' : ` slot ${h.slot}`}`)
            .join('; ');
        const describeMaybe = (hits: typeof rules.uncertain) =>
          hits.map((h) => `${describe([h])} (${h.reason})`).join('; ');
        if (hiding.length > 0) {
          checks.push({
            check: 'merchandising rule hides or buries it',
            status: 'fail',
            detail: `${describe(hiding)}: an active rule acts on this SKU for ${forPhrase}`,
          });
        } else if (maybeHiding.length > 0) {
          // What explain_query_rules calls unknown is unknown here too: never a fail, never a pass.
          checks.push({
            check: 'merchandising rule hides or buries it',
            status: 'unknown',
            detail: `${describeMaybe(maybeHiding)}: this tool cannot tell whether it acts on this SKU for ${forPhrase}`,
          });
        } else {
          checks.push({
            check: 'merchandising rule hides or buries it',
            status: 'pass',
            detail: `none of ${rules.activeRules} active rule(s) in force hides or buries this SKU for ${forPhrase}`,
          });
        }
        if (lifting.length > 0) {
          checks.push({
            check: 'merchandising rule pins or boosts it',
            status: 'pass',
            detail: `${describe(lifting)}: it may rank higher than relevance alone gives`,
          });
        }
        if (maybeLifting.length > 0) {
          adminNotes.push(
            `Rules that may pin or boost this SKU but could not be judged: ${describeMaybe(maybeLifting)}.`,
          );
        }
        adminNotes.push(
          "Rule matching is an approximation, shared with explain_query_rules: it reads ACTIVE search rules whose timeframe covers now (zone-less times are UTC, a date-only end covers that day) and compares the phrase to EQUALS, CONTAINS, STARTS_WITH and ENDS_WITH conditions ignoring case, after Unicode normalising and trimming, joined with AND or OR. Default rules, preview rules, empty or unknown conditions and unreadable timeframes are reported as unknown. It does not know the search service's own text handling or synonyms, so a rule can act when this says it does not, and the other way round.",
        );
        if (args.phrase === undefined) {
          adminNotes.push(
            'No phrase was given, so rules with phrase conditions were left out; give a phrase to evaluate them.',
          );
        }
      }
    }
    const page = pageLinks(scope, args.phrase ?? '', args.category_path, category.path);
    // The product link may carry upstream text (the URL): structured content only.
    const product = productLink(scope.storefront, { url: exists.firstUrl, sku: args.sku });
    return finish(ctx, scope, args.sku, checks, [...category.notes, ...page.notes, ...adminNotes], category, {
      ...page.structured,
      ...(product === undefined ? {} : { product }),
    });
  },
});

async function finish(
  ctx: ToolContext,
  scope: CommerceScope,
  sku: string,
  checks: Check[],
  extra: string[],
  category: Pick<Awaited<ReturnType<typeof withCategoryFilter>>, 'blocks' | 'structured'>,
  links: Record<string, string> = {},
) {
  const failed = checks.filter((c) => c.status === 'fail');
  const unknown = checks.filter((c) => c.status === 'unknown');
  const verdict =
    failed.length === 0 && unknown.length === 0
      ? 'no blocking problem found'
      : failed.length > 0
        ? `${failed.length} check(s) failed: ${failed.map((c) => c.check).join(', ')}`
        : `${unknown.length} check(s) could not be run`;
  const notes = [
    ...extra,
    'Checks reflect the search index now, or up to 30 seconds ago when _meta reports cache hits (LB_CACHE=off to avoid). Recent catalog changes can take minutes to appear, and cached storefront responses longer.',
  ];
  return shapeResult(ctx, {
    summary: `Diagnosis in scope "${scope.name}", ${await groupLabel(scope, scope.customerGroup)}: ${verdict}.`,
    notes,
    // The SKU is caller input echoed back: it goes in the data block, not the summary.
    blocks: [
      ...category.blocks,
      { source: 'checks', rows: checks.map((c) => ({ ...c, sku })), columns: ['check', 'status', 'detail'] },
    ],
    structured: {
      scope: describeScope(scope),
      sku,
      ...category.structured,
      verdict,
      items: checks,
      ...(Object.keys(links).length === 0 ? {} : { links }),
    },
  });
}
