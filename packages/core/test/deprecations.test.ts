// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  createLogger,
  DEPRECATED_CONFIG,
  type DeprecatedConfig,
  deprecationProblems,
  deprecationWarnings,
  VERSION,
} from '../src/index.ts';

const entry = (over: Partial<DeprecatedConfig> = {}): DeprecatedConfig => ({
  kind: 'env',
  name: 'LB_OLD_API_KEY',
  replacement: 'LB_NEW_API_KEY',
  deprecatedIn: '1.2.0',
  removedIn: '2.0.0',
  docs: 'docs/guide/upgrading.md',
  ...over,
});

describe('the registry', () => {
  it('is sound at this version (an entry whose removal release has come fails here)', () => {
    expect(deprecationProblems(DEPRECATED_CONFIG, VERSION)).toEqual([]);
  });

  it('fails once the removal release is reached, not before', () => {
    expect(deprecationProblems([entry()], '1.9.9')).toEqual([]);
    // A deprecation is written before the release that announces it.
    expect(deprecationProblems([entry()], '1.1.0')).toEqual([]);
    expect(deprecationProblems([entry()], '2.0.0').join()).toContain('remove the name and this entry');
    expect(deprecationProblems([entry()], '3.1.0')).toHaveLength(1);
  });

  it('refuses entries that break the policy or say too little', () => {
    const problem = (over: Partial<DeprecatedConfig>) => deprecationProblems([entry(over)], '1.2.0').join();
    expect(problem({ removedIn: '1.3.0' })).toContain('must be a major');
    expect(problem({ removedIn: '2.1.0' })).toContain('must be a major');
    // Before 1.0 a later minor may remove it, a patch may not.
    expect(problem({ deprecatedIn: '0.10.0', removedIn: '0.10.1' })).toContain('minor or major');
    expect(deprecationProblems([entry({ deprecatedIn: '0.10.0', removedIn: '0.11.0' })], '0.10.0')).toEqual(
      [],
    );
    expect(deprecationProblems([entry({ deprecatedIn: '0.10.0', removedIn: '1.0.0' })], '0.10.0')).toEqual(
      [],
    );
    expect(problem({ removedIn: 'soon' })).toContain('x.y.z');
    expect(problem({ replacement: ' ' })).toContain('no replacement');
    expect(problem({ docs: 'see the wiki' })).toContain('docs must be');
    expect(problem({ kind: 'flag', name: '--old' })).toContain('not a name');
    expect(deprecationProblems([entry(), entry()], '1.2.0').join()).toContain('listed twice');
    expect(deprecationProblems([], 'x')).toHaveLength(1);
  });
});

describe('deprecationWarnings', () => {
  it('names a set variable and its replacement, never its value', () => {
    const [line, ...rest] = deprecationWarnings({ env: { LB_OLD_API_KEY: 'sekret-value-1' } }, [entry()]);
    expect(rest).toEqual([]);
    expect(line).toBe(
      'The setting LB_OLD_API_KEY is deprecated since 1.2.0 and will be removed in 2.0.0. Use instead: LB_NEW_API_KEY. See docs/guide/upgrading.md.',
    );
    // The logger's redaction leaves the names readable.
    const out: string[] = [];
    createLogger({ sink: (l) => out.push(l) }).warn(line as string);
    expect(JSON.parse(out[0] as string).msg).toBe(line);
  });

  it('ignores unset and blank variables', () => {
    for (const env of [{}, { LB_OLD_API_KEY: undefined }, { LB_OLD_API_KEY: ' ' }])
      expect(deprecationWarnings({ env }, [entry()])).toEqual([]);
  });

  it('finds keys of the configuration file, also under any name', () => {
    const key = [entry({ kind: 'yaml', name: 'scopes.*.oldKey' })];
    const [line] = deprecationWarnings({ yaml: { scopes: { a: {}, b: { oldKey: 'sekret-value-2' } } } }, key);
    expect(line).toContain('scopes.*.oldKey');
    expect(line).not.toContain('sekret');
    for (const yaml of [undefined, null, 'x', {}, { scopes: null }, { scopes: { a: { other: 1 } } }])
      expect(deprecationWarnings({ yaml }, key)).toEqual([]);
  });

  it('finds options before -- only', () => {
    const flag = [entry({ kind: 'flag', name: 'old' })];
    expect(deprecationWarnings({ argv: ['admin', '--old=sekret-value-3'] }, flag).join()).toMatch(
      /^The option --old is deprecated(?!.*sekret)/,
    );
    expect(deprecationWarnings({ argv: ['--old', 'x'] }, flag)).toHaveLength(1);
    expect(deprecationWarnings({ argv: ['--older', 'old', '--', '--old'] }, flag)).toEqual([]);
  });
});
