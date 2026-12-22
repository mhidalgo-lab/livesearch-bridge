// SPDX-License-Identifier: Apache-2.0
// P8-01/P8-08, online: how the admin mutations behave. Run by a person with access, against a WRITABLE TESTING data
// space only. Every step first reads; `backup` must have run before any write, and `restore` puts the saved lists back.
//   LB_SPIKE_ADMIN_ENDPOINT, _ENVIRONMENT_ID, _API_KEY, _PRIVATE_KEY_FILE as in probe.ts, plus
//   LB_SPIKE_BACKUP_FILE=/private/dir/backup.json  node spikes/livesearch-admin/write-probe.ts <backup|check|synonyms|rules|category|restore>
// It writes one synthetic synonym group and one INACTIVE search rule and takes both away again. The backup holds store
// data: keep it outside the repository. The output is counts and yes/no answers, never store data.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { checkEndpoint, scrub, signGatewayJwt } from './guard.ts';

const need = (name: string): string => {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Set ${name}.`);
  return v;
};
const endpoint = checkEndpoint(need('LB_SPIKE_ADMIN_ENDPOINT'));
const environmentId = need('LB_SPIKE_ADMIN_ENVIRONMENT_ID');
const apiKey = need('LB_SPIKE_ADMIN_API_KEY');
const privateKey = readFileSync(need('LB_SPIKE_ADMIN_PRIVATE_KEY_FILE'), 'utf8');
const backupFile = need('LB_SPIKE_BACKUP_FILE');
const recipe = JSON.parse(readFileSync(new URL('./recipe.local.json', import.meta.url), 'utf8')) as {
  claims: Record<string, unknown>;
  extraHeaders: Record<string, string>;
};

const RULE_FIELDS =
  'id name description queryConditionGroup { joinOperator queryConditions { type value } } events { action { type slot } targetType targetValue notes } timeframe { start end } status preview rankingType trendingWindow lastUpdatedAt ruleType rankingBoost';
const READ_SYNONYMS = 'query S { synonyms { synonymsGroups { id type anchor terms } } }';
const READ_RULES = `query R { queryRules { queryRules { ${RULE_FIELDS} } } }`;
const READ_DEFAULT =
  'query D { defaultQueryRule { defaultQueryRule { id name status rankingType rankingBoost lastUpdatedAt ruleType } } }';
const READ_CATEGORY =
  'query C { categoryRules { categoryRules { ruleId categoryId path rankingType trendingWindow applyToSubcategories parentRuleId ruleUpdated rankingBoost } } }';
/** The only mutations this script can send. */
const WRITE = {
  synonyms: 'mutation WS($v: [SynonymsInput!]!) { synonyms(synonyms: $v) { message } }',
  rules: 'mutation WR($v: [QueryRuleInput!]!) { queryRules(queryRules: $v) { message } }',
  category: 'mutation WC($v: CategoryRuleInput!) { categoryRule(categoryRule: $v) { message } }',
  categoryDelete: 'mutation WD($id: String) { deleteCategoryRule(categoryId: $id) { message } }',
} as const;

type Json = Record<string, unknown>;
async function send(query: string, variables: Json = {}): Promise<Json> {
  const jwt = await signGatewayJwt(privateKey, recipe.claims, Math.floor(Date.now() / 1000));
  const res = await fetch(endpoint, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      ...recipe.extraHeaders,
      'x-api-key': apiKey,
      'magento-environment-id': environmentId,
      'x-gw-signature': jwt,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as { data?: Json; errors?: Array<{ message?: string }> };
  if (res.status !== 200 || (body.errors ?? []).length > 0) {
    const text = (body.errors ?? []).map((e) => e.message ?? '?').join(' | ');
    throw new Error(`HTTP ${res.status}: ${scrub(text, [apiKey, environmentId])}`);
  }
  return body.data ?? {};
}

interface Synonym {
  id: string;
  type: string;
  anchor: string | null;
  terms: string[];
}
type Rule = Json & { id: string; status: string };
const readSynonyms = async () =>
  ((await send(READ_SYNONYMS))['synonyms'] as { synonymsGroups: Synonym[] }).synonymsGroups;
const readRules = async () => ((await send(READ_RULES))['queryRules'] as { queryRules: Rule[] }).queryRules;
/** An order-free, key-order-free text of a list, without the timestamps the service sets. */
const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([k]) => k !== 'lastUpdatedAt')
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, x]) => [k, canon(x)]),
        )
      : v;
const same = (a: Json[], b: Json[]) =>
  JSON.stringify(a.map((x) => JSON.stringify(canon(x))).sort()) ===
  JSON.stringify(b.map((x) => JSON.stringify(canon(x))).sort());
const synonymInput = (s: Synonym) => ({ id: s.id, type: s.type, anchor: s.anchor ?? '', terms: s.terms });
const ruleInput = ({ lastUpdatedAt: _u, ...r }: Rule) =>
  Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null));

interface Backup {
  environment: string;
  synonyms: Synonym[];
  rules: Rule[];
  category: Json;
}
function loadBackup(): Backup {
  const b = JSON.parse(readFileSync(backupFile, 'utf8')) as Backup;
  if (b.environment !== environmentId) throw new Error('The backup is of another data space.');
  return b;
}

const step = process.argv[2];
if (step === 'backup') {
  if (existsSync(backupFile)) throw new Error('The backup file exists: not overwriting it.');
  const [synonyms, rules] = [await readSynonyms(), await readRules()];
  const extra = { defaultRule: await send(READ_DEFAULT), category: await send(READ_CATEGORY) };
  writeFileSync(backupFile, JSON.stringify({ environment: environmentId, synonyms, rules, ...extra }), {
    mode: 0o600,
    flag: 'wx',
  });
  const cats = ((extra.category['categoryRules'] as Json)['categoryRules'] as Json[]) ?? [];
  const def = (extra.defaultRule['defaultQueryRule'] as Json | null)?.['defaultQueryRule'];
  console.log('synonym groups:', synonyms.length, 'types:', [...new Set(synonyms.map((s) => s.type))]);
  console.log('empty or null anchors:', synonyms.filter((s) => !s.anchor).length);
  console.log('search rules:', rules.length, 'active:', rules.filter((r) => r.status === 'ACTIVE').length);
  console.log(
    'rules of type DEFAULT_RULE in the list:',
    rules.filter((r) => r['ruleType'] === 'DEFAULT_RULE').length,
  );
  console.log('default rule present:', def != null);
  console.log('categories:', cats.length, 'with a rule:', cats.filter((c) => c['ruleId']).length);
} else if (step === 'check') {
  const b = loadBackup();
  console.log('synonyms equal the backup:', same((await readSynonyms()) as never, b.synonyms as never));
  console.log('rules equal the backup:', same(await readRules(), b.rules));
  // Category rules: which fields differ from the backup, as names and kinds of value only.
  const old = ((b.category['categoryRules'] as Json)['categoryRules'] as Json[]) ?? [];
  const now = ((await send(READ_CATEGORY))['categoryRules'] as { categoryRules: Json[] }).categoryRules;
  const kind = (v: unknown) =>
    v === null ? 'null' : typeof v === 'boolean' || typeof v === 'number' ? String(v) : typeof v;
  const byId = new Map(old.map((c) => [c['categoryId'], c]));
  const diffs = now.flatMap((c) =>
    Object.keys(c)
      .filter((k) => JSON.stringify(c[k]) !== JSON.stringify(byId.get(c['categoryId'])?.[k]))
      .map((k) => `${k}: ${kind(byId.get(c['categoryId'])?.[k])} -> ${kind(c[k])}`),
  );
  console.log('categories:', old.length, '->', now.length, '; field differences:', diffs);
} else if (step === 'synonyms') {
  const b = loadBackup();
  const before = await readSynonyms();
  if (!same(before as never, b.synonyms as never))
    throw new Error('The list changed since the backup: stop.');
  console.log(
    'an equivalent group repeats its anchor in its terms:',
    before.filter((s) => s.type === 'EQUIVALENT').map((s) => s.terms.includes(s.anchor ?? '')),
  );
  console.log(
    'ids look like UUIDs:',
    before.every((s) => /^[0-9a-f-]{36}$/i.test(s.id)),
  );
  const probe: Synonym = {
    id: crypto.randomUUID(),
    type: 'ONE_WAY',
    anchor: 'lbprobeanchor',
    terms: ['lbprobeterm'],
  };
  try {
    const m = await send(WRITE.synonyms, { v: [...before, probe].map(synonymInput) });
    console.log('answer to the add:', scrub(JSON.stringify(m), [environmentId]));
    const added = await readSynonyms();
    const mine = added.filter((s) => s.anchor === probe.anchor);
    console.log('after the add:', added.length, 'groups; ours found:', mine.length);
    console.log('our id kept:', mine[0]?.id === probe.id, '; type kept:', mine[0]?.type === probe.type);
    console.log(
      'others unchanged:',
      same(added.filter((s) => s.anchor !== probe.anchor) as never, before as never),
    );
  } finally {
    await send(WRITE.synonyms, { v: b.synonyms.map(synonymInput) });
    const after = await readSynonyms();
    console.log('after sending the original list:', after.length, 'groups');
    console.log('the mutation replaces the whole list:', !after.some((s) => s.anchor === probe.anchor));
    console.log('equal the backup:', same(after as never, b.synonyms as never));
  }
} else if (step === 'rules') {
  const b = loadBackup();
  const before = await readRules();
  if (!same(before, b.rules)) throw new Error('The list changed since the backup: stop.');
  const probe = {
    id: crypto.randomUUID(),
    name: 'lbprobe inactive rule',
    description: 'livesearch-bridge probe',
    queryConditionGroup: {
      joinOperator: 'OR',
      queryConditions: [{ type: 'EQUALS', value: 'lbprobephrase' }],
    },
    events: [{ action: { type: 'BURY' }, targetType: 'SKU', targetValue: 'LBPROBE-SKU' }],
    status: 'INACTIVE',
    preview: false,
    rankingType: 'NONE',
    ruleType: 'SEARCH_QUERY',
  };
  try {
    const m = await send(WRITE.rules, { v: [...before.map(ruleInput), probe] });
    console.log('answer to the add:', scrub(JSON.stringify(m), [environmentId]));
    const added = await readRules();
    const mine = added.find((r) => r['name'] === probe.name);
    console.log('after the add:', added.length, 'rules; ours found:', mine !== undefined);
    // Our own synthetic rule, so its values can be shown.
    console.log(
      'our rule as read back:',
      JSON.stringify({ ...mine, id: mine?.id === probe.id ? 'kept' : 'changed' }),
    );
  } finally {
    await send(WRITE.rules, { v: b.rules.map(ruleInput) });
    const after = await readRules();
    console.log('after sending the original list:', after.length, 'rules');
    console.log('the mutation replaces the whole list:', !after.some((r) => r['name'] === probe.name));
    console.log('equal the backup:', same(after, b.rules));
  }
} else if (step === 'category') {
  // Category rules have no inactive status: this one is live for a moment, and buries a SKU that does not exist.
  const DETAIL =
    'query CD($path: String) { categoryRuleDetail(path: $path) { ruleId rankingType trendingWindow applyToSubcategories parentRuleId rankingBoost categoryId path events { action { type slot } targetType targetValue notes } } }';
  const list = async () =>
    ((await send(READ_CATEGORY))['categoryRules'] as { categoryRules: Json[] }).categoryRules;
  const withRule = (l: Json[]) => l.filter((c) => c['ruleId']).length;
  const before = await list();
  if (withRule(before) !== 0) throw new Error('A category has a rule: stop.');
  const paths = before.map((c) => String(c['path']));
  const leaf = before.find((c) => c['path'] && !paths.some((p) => p.startsWith(`${c['path']}/`)));
  if (leaf === undefined) throw new Error('No leaf category.');
  const categoryId = String(leaf['categoryId']);
  const detail = async () =>
    (await send(DETAIL, { path: leaf['path'] }))['categoryRuleDetail'] as Json | null;
  const show = (d: Json | null) =>
    JSON.stringify(d && { ...d, ruleId: d['ruleId'] ? 'set' : d['ruleId'], categoryId: 'x', path: 'x' });
  const input = (skus: string[], ruleId?: unknown) => ({
    ...(ruleId ? { ruleId } : {}),
    categoryId,
    preview: false,
    rankingType: 'NONE',
    applyToSubcategories: false,
    events: skus.map((targetValue) => ({ action: { type: 'BURY' }, targetType: 'SKU', targetValue })),
  });
  console.log('detail without a rule:', show(await detail()));
  try {
    const m = await send(WRITE.category, { v: input(['LBPROBE-SKU']) });
    console.log('answer to the create:', scrub(JSON.stringify(m), [environmentId, categoryId]));
    const one = await detail();
    console.log('after the create:', show(one), '; categories with a rule:', withRule(await list()));
    await send(WRITE.category, { v: input(['LBPROBE-SKU-2'], one?.['ruleId']) });
    const two = await detail();
    console.log('after the update:', show(two), '; same rule id:', two?.['ruleId'] === one?.['ruleId']);
  } finally {
    const m = await send(WRITE.categoryDelete, { id: categoryId });
    console.log('answer to the delete:', scrub(JSON.stringify(m), [environmentId, categoryId]));
    console.log('after the delete:', show(await detail()));
    const after = await list();
    console.log('categories with a rule:', withRule(after), '; list as before:', same(after, before));
  }
} else if (step === 'restore') {
  const b = loadBackup();
  await send(WRITE.synonyms, { v: b.synonyms.map(synonymInput) });
  await send(WRITE.rules, { v: b.rules.map(ruleInput) });
  console.log('synonyms equal the backup:', same((await readSynonyms()) as never, b.synonyms as never));
  console.log('rules equal the backup:', same(await readRules(), b.rules));
} else {
  throw new Error('Unknown step.');
}
