// SPDX-License-Identifier: Apache-2.0
import { type CommerceScope, silentLogger } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfigFile } from '../src/config.ts';
import { contextFactory, hiddenTools, selectTools } from '../src/stdio.ts';

const BASE = { LB_ENVIRONMENT_ID: 'lb-test-0000-env', LB_API_KEY: 'lb-test-public-api-key-0001' };

describe('parseConfigFile on broken YAML', () => {
  it('says where, without quoting the file', () => {
    const pasted = 'pasted-secret-value';
    for (const text of [
      `a: b\n${pasted}\nc: d`,
      `scopes:\n  a: {apiKey: *${pasted}}`,
      `a: @${pasted}`,
      `a: 1\n "${pasted}`,
    ]) {
      let message = '';
      try {
        parseConfigFile(text, BASE);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('LB_CONFIG');
      expect(message).not.toContain(pasted);
    }
    expect(() => parseConfigFile('a: "x', BASE)).toThrow(/not valid YAML: [A-Z_]+ at line 1/);
  });
});

describe('loadConfig (env)', () => {
  it('builds one default scope with storefront defaults', () => {
    const c = loadConfig(BASE);
    if (c.kind !== 'ready') throw new Error('expected ready');
    expect(c.scopes[0]).toMatchObject({
      name: 'default',
      websiteCode: 'base',
      storeCode: 'main_website_store',
      storeViewCode: 'default',
      customerGroup: '0',
      api: 'catalog-service',
      environment: 'production',
    });
    expect(JSON.stringify(c)).not.toContain(BASE.LB_API_KEY);
  });

  it('starts in setup mode without an environment id', () => {
    expect(loadConfig({}).kind).toBe('setup');
  });

  it('starts in setup mode, naming what is missing, when the key is empty or absent', () => {
    const noKey = loadConfig({ LB_ENVIRONMENT_ID: 'lb-test-0000-env', LB_API_KEY: '  ' });
    expect(noKey).toMatchObject({ kind: 'setup', missing: ['LB_API_KEY'] });
    expect(loadConfig({ LB_API_KEY: BASE.LB_API_KEY })).toMatchObject({
      kind: 'setup',
      missing: ['LB_ENVIRONMENT_ID'],
    });
    expect(loadConfig({})).toMatchObject({ missing: ['LB_ENVIRONMENT_ID', 'LB_API_KEY'] });
  });

  it('fails on malformed or contradictory settings even when a credential is missing (ADR-0024)', () => {
    const noKey = { LB_ENVIRONMENT_ID: 'lb-test-0000-env' };
    expect(() => loadConfig({ LB_ENVIRONMENT_ID: 'no spaces allowed' })).toThrow(/environment id/);
    expect(() => loadConfig({ LB_API_KEY: 'has a space' })).toThrow(/does not look like an API key/);
    expect(() => loadConfig({ ...noKey, LB_ENVIRONMENT: 'staging' })).toThrow(/production, sandbox/);
    expect(() => loadConfig({ ...noKey, LB_GROUPS: 'nope' })).toThrow(/Unknown group/);
    expect(() => loadConfig({ ...noKey, LB_CALL_BUDGET: '1000' })).toThrow(/LB_CALL_BUDGET/);
    expect(() => loadConfig({ ...noKey, LB_STOREFRONT_PRODUCT_PATH: 'x' })).toThrow(/LB_STOREFRONT_URL/);
    expect(() => loadConfig({ ...noKey, LB_ADMIN_API_KEY: 'lb-test-admin-key-0001' })).toThrow(/needs both/);
  });

  it('rejects unknown LB_ names, but ignores the live-suite names', () => {
    expect(() => loadConfig({ ...BASE, LB_STORECODE: 'x' })).toThrow(/Unknown setting LB_STORECODE/);
    expect(loadConfig({ ...BASE, LB_LIVE_ENVIRONMENT_ID: 'x' }).kind).toBe('ready');
  });

  it('validates values', () => {
    expect(() => loadConfig({ ...BASE, LB_ENVIRONMENT: 'staging' })).toThrow(/production, sandbox/);
    expect(() => loadConfig({ ...BASE, LB_CUSTOMER_GROUP: 'wholesale' })).toThrow(/customer group/);
    expect(() => loadConfig({ ...BASE, LB_CALL_BUDGET: '1000' })).toThrow(/LB_CALL_BUDGET/);
  });

  it('allows a test endpoint on loopback only', () => {
    expect(() => loadConfig({ ...BASE, LB_TEST_ENDPOINT: 'https://evil.example/graphql' })).toThrow(
      /loopback/,
    );
    const c = loadConfig({ ...BASE, LB_TEST_ENDPOINT: 'http://127.0.0.1:9999/graphql' });
    expect(c.kind === 'ready' && c.endpointOverride).toBe('http://127.0.0.1:9999/graphql');
  });

  it('selects tools by allowlist and group, refusing unknown names', () => {
    const c = loadConfig({ ...BASE, LB_TOOLS: 'whoami,search_products' });
    if (c.kind !== 'ready') throw new Error('expected ready');
    expect(selectTools(c).map((t) => t.name)).toEqual(['whoami', 'search_products']);
    expect(() => selectTools({ ...c, tools: ['nope'] })).toThrow(ConfigError);
    const g = loadConfig({ ...BASE, LB_GROUPS: 'core,search' });
    if (g.kind !== 'ready') throw new Error('expected ready');
    expect(
      selectTools(g)
        .map((t) => t.group)
        .every((x) => x === 'core' || x === 'search'),
    ).toBe(true);
  });

  it('hides tools above the call budget', () => {
    const c = loadConfig({ ...BASE, LB_CALL_BUDGET: '4' });
    if (c.kind !== 'ready') throw new Error('expected ready');
    expect(selectTools(c).map((t) => t.name)).not.toContain('diagnose_product_visibility');
  });

  it('names the tools the call budget hides, and hands the names to every call context (whoami)', () => {
    const c = loadConfig({ ...BASE, LB_CALL_BUDGET: '4' });
    if (c.kind !== 'ready') throw new Error('expected ready');
    const hidden = hiddenTools(c);
    expect(hidden).toContain('diagnose_product_visibility');
    expect(hidden).toContain('check_search_queries');
    expect(hidden).toEqual([...hidden].sort());
    // Hidden and offered never overlap.
    const offered = selectTools(c).map((t) => t.name);
    expect(hidden.filter((n) => offered.includes(n))).toEqual([]);
    const ctx = contextFactory(c, {
      fetch: async () => new Response(null, { status: 503 }),
      logger: silentLogger,
    })();
    expect(ctx.hiddenByBudget).toEqual(hidden);
    const roomy = loadConfig(BASE);
    if (roomy.kind !== 'ready') throw new Error('expected ready');
    expect(hiddenTools(roomy)).toEqual([]);
  });
});

describe('parseConfigFile', () => {
  const env = { LB_API_KEY: BASE.LB_API_KEY };
  const yaml = `
defaults:
  environmentId: lb-test-0000-env
  apiKey: \${LB_API_KEY}
scopes:
  guest: {}
  wholesale:
    customerGroup: 2
defaultScope: guest
`;

  it('reads named scopes with defaults and env references', () => {
    const f = parseConfigFile(yaml, env);
    expect(f.scopes.map((s) => [s.name, (s as CommerceScope).customerGroup])).toEqual([
      ['guest', '0'],
      ['wholesale', '2'],
    ]);
    expect((f.scopes[0] as CommerceScope).apiKey?.reveal()).toBe(BASE.LB_API_KEY);
  });

  it('takes the key of the defaults when a scope leaves apiKey empty', () => {
    const f = parseConfigFile(yaml.replace('guest: {}', 'guest:\n    apiKey:'), env);
    expect((f.scopes[0] as CommerceScope).apiKey?.reveal()).toBe(BASE.LB_API_KEY);
  });

  it('refuses a literal key, unknown keys and missing references', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
    expect(() => parseConfigFile(yaml.replace('${LB_API_KEY}', 'literal-key-123'), env)).toThrow(
      /environment reference/,
    );
    expect(() => parseConfigFile(`${yaml}\nextra: 1`, env)).toThrow(/unknown key/);
    expect(() => parseConfigFile(yaml, {})).toThrow(/not set/);
    expect(() => parseConfigFile('scopes: *nothing', env)).toThrow(/YAML alias/);
  });

  it('never quotes a key that was pasted where a name belongs', () => {
    const pasted = 'Zq9'.repeat(10);
    for (const text of [
      `${yaml}\n${pasted}:`,
      `defaults: {apiKey:${pasted}}`,
      `scopes:\n  a:\n    ${pasted}:`,
    ]) {
      let message = '';
      try {
        parseConfigFile(text, env);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/not shown/);
      expect(message).not.toContain(pasted);
    }
    expect(() => parseConfigFile(`${yaml}\nextras: 1`, env)).toThrow(/unknown key\(s\) extras/);
  });

  it('loads through LB_CONFIG and lets LB_SCOPE pick the default', () => {
    const c = loadConfig({ ...env, LB_CONFIG: '/x.yaml', LB_SCOPE: 'wholesale' }, () => yaml);
    expect(c.kind === 'ready' && c.defaultScope).toBe('wholesale');
  });
});

describe('customer group names', () => {
  it('reads LB_CUSTOMER_GROUP_NAMES for the default scope', () => {
    const c = loadConfig({ ...BASE, LB_CUSTOMER_GROUP_NAMES: '0=Guest, 2=Wholesale' });
    if (c.kind !== 'ready') throw new Error('expected ready');
    expect((c.scopes[0] as CommerceScope).customerGroupNames).toEqual({ '0': 'Guest', '2': 'Wholesale' });
  });

  it('refuses bad names with our message', () => {
    for (const bad of ['2', 'x=Guest', '2=<b>', `2=${'a'.repeat(41)}`, '2=a\u0007b', '2=A,2=B']) {
      expect(() => loadConfig({ ...BASE, LB_CUSTOMER_GROUP_NAMES: bad }), bad).toThrow(
        /LB_CUSTOMER_GROUP_NAMES/,
      );
    }
  });

  it('merges YAML defaults and scope names, scope winning', () => {
    const f = parseConfigFile(
      `
defaults:
  environmentId: lb-test-0000-env
  customerGroupNames: { 0: Guest, 2: Wholesale }
scopes:
  a: {}
  b:
    customerGroupNames: { 2: Trade }
`,
      {},
    );
    expect((f.scopes[0] as CommerceScope).customerGroupNames).toEqual({ '0': 'Guest', '2': 'Wholesale' });
    expect((f.scopes[1] as CommerceScope).customerGroupNames).toEqual({ '0': 'Guest', '2': 'Trade' });
  });

  it('refuses a non-string name in YAML', () => {
    expect(() =>
      parseConfigFile(
        'scopes:\n  a:\n    environmentId: lb-test-0000-env\n    customerGroupNames: { 2: [x] }\n',
        {},
      ),
    ).toThrow(/must be a string/);
  });
});

describe('storefront links', () => {
  it('reads LB_STOREFRONT_URL and patterns, normalising the slash', () => {
    const c = loadConfig({
      ...BASE,
      LB_STOREFRONT_URL: 'https://shop.example.test/',
      LB_STOREFRONT_SEARCH_PATH: 'search?q={phrase}',
    });
    if (c.kind !== 'ready') throw new Error('expected ready');
    expect(c.scopes[0]?.storefront).toEqual({
      url: 'https://shop.example.test',
      searchPath: 'search?q={phrase}',
    });
  });

  it('has no storefront by default', () => {
    const c = loadConfig(BASE);
    expect(c.kind === 'ready' && c.scopes[0]?.storefront).toBeUndefined();
  });

  it('allows http for loopback only and refuses credentials, query and fragment', () => {
    expect(loadConfig({ ...BASE, LB_STOREFRONT_URL: 'http://localhost:3000' }).kind).toBe('ready');
    for (const bad of [
      'http://shop.example.test',
      'https://u:p@shop.example.test',
      'https://shop.example.test/?x=1',
      'https://shop.example.test/#top',
      'shop.example.test',
    ]) {
      expect(() => loadConfig({ ...BASE, LB_STOREFRONT_URL: bad }), bad).toThrow(/storefront URL/);
    }
  });

  it('validates patterns and wants the URL for them', () => {
    const url = 'https://shop.example.test';
    expect(() =>
      loadConfig({ ...BASE, LB_STOREFRONT_URL: url, LB_STOREFRONT_SEARCH_PATH: 'search' }),
    ).toThrow(/\{phrase\}/);
    expect(() =>
      loadConfig({ ...BASE, LB_STOREFRONT_URL: url, LB_STOREFRONT_CATEGORY_PATH: '/c/{category_path}' }),
    ).toThrow(/relative/);
    expect(() => loadConfig({ ...BASE, LB_STOREFRONT_SEARCH_PATH: 'search?q={phrase}' })).toThrow(
      /LB_STOREFRONT_URL/,
    );
  });

  it('reads per-scope storefronts from YAML, with default patterns', () => {
    const f = parseConfigFile(
      `
defaults:
  environmentId: lb-test-0000-env
  storefrontSearchPath: "search?q={phrase}"
scopes:
  a:
    storefrontUrl: https://a.example.test/
  b: {}
`,
      {},
    );
    expect(f.scopes[0]?.storefront).toEqual({
      url: 'https://a.example.test',
      searchPath: 'search?q={phrase}',
    });
    expect(f.scopes[1]?.storefront).toBeUndefined();
    expect(() =>
      parseConfigFile(
        'scopes:\n  a:\n    environmentId: lb-test-0000-env\n    storefrontUrl: http://x.test\n',
        {},
      ),
    ).toThrow(/https/);
  });
});

describe('admin links (P7-09)', () => {
  it('reads LB_ADMIN_URL, normalising the slash, and has none by default', () => {
    const c = loadConfig({ ...BASE, LB_ADMIN_URL: 'https://admin.example.test/admin/' });
    expect(c.kind === 'ready' && (c.scopes[0] as CommerceScope).adminUrl).toBe(
      'https://admin.example.test/admin',
    );
    const none = loadConfig(BASE);
    expect(none.kind === 'ready' && (none.scopes[0] as CommerceScope).adminUrl).toBeUndefined();
  });

  it('refuses http (outside loopback), credentials, a query and a fragment', () => {
    for (const bad of [
      'http://admin.example.test',
      'https://u:p@admin.example.test',
      'https://admin.example.test/?x=1',
      'https://admin.example.test/#top',
      'admin.example.test',
    ]) {
      expect(() => loadConfig({ ...BASE, LB_ADMIN_URL: bad }), bad).toThrow(/admin URL/);
    }
  });

  it('reads adminUrl per scope from YAML, with defaults', () => {
    const f = parseConfigFile(
      `
defaults:
  environmentId: lb-test-0000-env
  adminUrl: https://admin.example.test/admin
scopes:
  a: {}
  b:
    adminUrl: https://other.example.test/backoffice/
`,
      {},
    );
    expect((f.scopes[0] as CommerceScope).adminUrl).toBe('https://admin.example.test/admin');
    expect((f.scopes[1] as CommerceScope).adminUrl).toBe('https://other.example.test/backoffice');
    expect(() =>
      parseConfigFile(
        'scopes:\n  a:\n    environmentId: lb-test-0000-env\n    adminUrl: http://x.test\n',
        {},
      ),
    ).toThrow(/admin URL/);
  });

  it('does not apply to a Commerce Optimizer scope', () => {
    expect(() =>
      loadConfig({
        LB_API: 'optimizer',
        LB_OPTIMIZER_TENANT_ID: 'tenant-1',
        LB_OPTIMIZER_VIEW_ID: 'view-1',
        LB_ADMIN_URL: 'https://admin.example.test',
      }),
    ).toThrow(/LB_ADMIN_URL/);
    expect(() =>
      parseConfigFile(
        'scopes:\n  v:\n    api: optimizer\n    tenantId: t-1\n    viewId: v-1\n    adminUrl: https://a.example.test\n',
        {},
      ),
    ).toThrow(/adminUrl/);
  });
});

describe('Commerce Optimizer scopes (ADR-0013)', () => {
  const OPT = {
    LB_API: 'optimizer',
    LB_OPTIMIZER_TENANT_ID: 'lb-tenant-01',
    LB_OPTIMIZER_VIEW_ID: 'lb-view-all',
  };
  const ready = (env: Record<string, string>) => {
    const c = loadConfig(env);
    if (c.kind !== 'ready') throw new Error('expected ready');
    return c.scopes[0];
  };

  it('builds an optimizer scope from LB_OPTIMIZER_* without a data space or a key', () => {
    expect(ready(OPT)).toMatchObject({
      api: 'optimizer',
      region: 'na1',
      environment: 'production',
      tenantId: 'lb-tenant-01',
      viewId: 'lb-view-all',
      credentialId: 'scope:default',
    });
    const full = ready({
      ...OPT,
      LB_ENVIRONMENT: 'sandbox',
      LB_OPTIMIZER_PRICE_BOOK_ID: 'wholesale',
      LB_OPTIMIZER_POLICIES: 'Brand=Acme, Line=Outdoor Gear',
    });
    expect(full).toMatchObject({
      environment: 'sandbox',
      priceBookId: 'wholesale',
      policies: { Brand: 'Acme', Line: 'Outdoor Gear' },
    });
  });

  it('names what is missing instead of failing', () => {
    expect(loadConfig({ LB_API: 'optimizer' })).toMatchObject({
      kind: 'setup',
      missing: ['LB_OPTIMIZER_TENANT_ID', 'LB_OPTIMIZER_VIEW_ID'],
    });
    expect(loadConfig({ LB_API: 'optimizer', LB_OPTIMIZER_TENANT_ID: 'x' })).toMatchObject({
      kind: 'setup',
      missing: ['LB_OPTIMIZER_VIEW_ID'],
    });
  });

  it('refuses a key (private views are not supported) and Catalog Service settings', () => {
    expect(() => loadConfig({ ...OPT, LB_API_KEY: 'k' })).toThrow(/Private catalog views .* not supported/);
    expect(() => loadConfig({ ...OPT, LB_CUSTOMER_GROUP: '2' })).toThrow(/LB_CUSTOMER_GROUP do not apply/);
    expect(() => loadConfig({ ...OPT, LB_ENVIRONMENT_ID: 'lb-test-0000-env' })).toThrow(/do not apply/);
    // Empty values (a client that substitutes unset settings) are not a conflict.
    expect(ready({ ...OPT, LB_API_KEY: '', LB_ENVIRONMENT_ID: '', LB_CUSTOMER_GROUP: '' })?.api).toBe(
      'optimizer',
    );
  });

  it('validates every field in our words', () => {
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_REGION: 'zz9' })).toThrow(/region must be one of na1/);
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_TENANT_ID: '../x' })).toThrow(/tenant id/);
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_VIEW_ID: 'a b' })).toThrow(/catalog view id/);
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_PRICE_BOOK_ID: 'a\nb' })).toThrow(/price book id/);
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_POLICIES: 'Bad Name=x' })).toThrow(/policy name/);
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_POLICIES: 'Brand=a\r\nHost: x' })).toThrow(/policy value/);
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_POLICIES: 'Brand' })).toThrow(/Brand=Acme/);
    expect(() => loadConfig({ ...OPT, LB_ENVIRONMENT: 'staging' })).toThrow(/LB_ENVIRONMENT/);
  });

  it('accepts the new names and still rejects unknown ones', () => {
    expect(() => loadConfig({ ...OPT, LB_OPTIMIZER_VIEW: 'x' })).toThrow(
      /Unknown setting LB_OPTIMIZER_VIEW\b/,
    );
    expect(() => loadConfig({ ...BASE, LB_OPTIMIZER_VIEW_ID: 'x' })).toThrow(
      /only apply with LB_API=optimizer/,
    );
  });

  const yaml = `
defaults:
  environmentId: lb-test-0000-env
  apiKey: \${LB_API_KEY}
scopes:
  shop: {}
  view:
    api: optimizer
    environment: sandbox
    tenantId: lb-tenant-01
    viewId: lb-view-all
    priceBookId: wholesale
    policies: { Brand: Acme }
  lighting:
    api: optimizer
    tenantId: lb-tenant-01
    viewId: lb-view-lighting
`;
  const env = { LB_API_KEY: BASE.LB_API_KEY };

  it('reads optimizer scopes next to a Catalog Service one; defaults for the other kind do not apply', () => {
    const f = parseConfigFile(yaml, env);
    expect(f.scopes.map((s) => [s.name, s.api])).toEqual([
      ['shop', 'catalog-service'],
      ['view', 'optimizer'],
      ['lighting', 'optimizer'],
    ]);
    expect(f.scopes[1]).toMatchObject({
      environment: 'sandbox',
      region: 'na1',
      priceBookId: 'wholesale',
      policies: { Brand: 'Acme' },
    });
    expect(JSON.stringify(f.scopes[1])).not.toContain(BASE.LB_API_KEY);
  });

  it('refuses private-view settings, commerce fields and missing ids in YAML', () => {
    const one = (body: string) => `scopes:\n  v:\n    api: optimizer\n${body}`;
    const ids = '    tenantId: t1\n    viewId: v1\n';
    expect(() => parseConfigFile(one(`${ids}    viewAccessToken: abc\n`), {})).toThrow(
      /Private catalog views .* not supported/,
    );
    expect(() => parseConfigFile(one(`${ids}    privateKey: abc\n`), {})).toThrow(/not supported/);
    expect(() => parseConfigFile(one(`${ids}    apiKey: \${LB_API_KEY}\n`), env)).toThrow(
      /apiKey does not apply/,
    );
    expect(() => parseConfigFile(one(`${ids}    customerGroup: 2\n`), {})).toThrow(
      /do not apply to an optimizer scope/,
    );
    expect(() => parseConfigFile(one('    viewId: v1\n'), {})).toThrow(/tenantId is required/);
    expect(() => parseConfigFile(one('    tenantId: t1\n'), {})).toThrow(/viewId is required/);
    expect(() => parseConfigFile(one(`${ids}    policies: { Bad Name: x }\n`), {})).toThrow(/policy name/);
    expect(() =>
      parseConfigFile('scopes:\n  a:\n    environmentId: lb-test-0000-env\n    viewId: v1\n', {}),
    ).toThrow(/only apply with api: optimizer/);
  });
});

describe('phase 2 review fixes', () => {
  const base = { LB_ENVIRONMENT_ID: 'env-00000001' };
  it('refuses an API key with spaces or control characters, without echoing it', () => {
    expect(() => loadConfig({ ...base, LB_API_KEY: 'has space inside' })).toThrow(
      /LB_API_KEY does not look like/,
    );
    try {
      loadConfig({ ...base, LB_API_KEY: 'abc\u0001defgh' });
    } catch (e) {
      expect(String(e)).not.toContain('abc');
    }
  });
  it('runs tasks and the view unless LB_TASKS or LB_APPS is off', () => {
    const env = { ...base, LB_API_KEY: 'k-12345678' };
    expect(loadConfig(env)).toMatchObject({ tasks: true, apps: true });
    expect(loadConfig({ ...env, LB_TASKS: 'OFF', LB_APPS: 'off' })).toMatchObject({
      tasks: false,
      apps: false,
    });
    expect(() => loadConfig({ ...env, LB_TASKS: 'maybe' })).toThrow(/LB_TASKS/);
  });

  it('accepts LB_CACHE in any case', () => {
    const c = loadConfig({ ...base, LB_API_KEY: 'k-12345678', LB_CACHE: 'OFF' });
    expect(c.kind === 'ready' && c.cache).toBe(false);
  });
  it('refuses env scope settings that a config file would ignore', () => {
    const file = 'scopes:\n  a:\n    environmentId: e\n    apiKey: ${LB_API_KEY}\n';
    expect(() =>
      loadConfig(
        { LB_CONFIG: 'x.yaml', LB_API_KEY: 'k-12345678', LB_STOREFRONT_URL: 'https://shop.example.test' },
        () => file,
      ),
    ).toThrow(/LB_STOREFRONT_URL does not apply with LB_CONFIG/);
  });
});
