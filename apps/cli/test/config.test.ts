// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfigFile } from '../src/config.ts';
import { selectTools } from '../src/stdio.ts';

const BASE = { LB_ENVIRONMENT_ID: 'lb-test-0000-env', LB_API_KEY: 'lb-test-public-api-key-0001' };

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
    expect(f.scopes.map((s) => [s.name, s.customerGroup])).toEqual([
      ['guest', '0'],
      ['wholesale', '2'],
    ]);
    expect(f.scopes[0]?.apiKey?.reveal()).toBe(BASE.LB_API_KEY);
  });

  it('refuses a literal key, unknown keys and missing references', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
    expect(() => parseConfigFile(yaml.replace('${LB_API_KEY}', 'literal-key-123'), env)).toThrow(
      /environment reference/,
    );
    expect(() => parseConfigFile(`${yaml}\nextra: 1`, env)).toThrow(/unknown key/);
    expect(() => parseConfigFile(yaml, {})).toThrow(/not set/);
  });

  it('loads through LB_CONFIG and lets LB_SCOPE pick the default', () => {
    const c = loadConfig({ ...env, LB_CONFIG: '/x.yaml', LB_SCOPE: 'wholesale' }, () => yaml);
    expect(c.kind === 'ready' && c.defaultScope).toBe('wholesale');
  });
});
