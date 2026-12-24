// SPDX-License-Identifier: Apache-2.0
// A database made by any published release upgrades (ADR-0027). The storage contract upgrades from every schema version
// of this build, on SQLite and D1; this file makes sure those are the schemas the releases really shipped.
import { createHash } from 'node:crypto';
import {
  createSqlStorage,
  currentVersion,
  LATEST_VERSION,
  MIGRATIONS,
  migrate,
} from '@livesearch-bridge/storage';
import { describe, expect, it } from 'vitest';
import { openSqlite } from '../src/index.ts';

/** The schema version of each release that has a database (from 0.3.0). A release that adds none needs no line. */
const RELEASES: Readonly<Record<string, number>> = {
  '0.3.0': 4,
  '0.5.0': 7,
  '0.6.0': 8,
  '0.7.0': 9,
  '0.8.0': 10,
  '0.9.0': 13,
};

/** SHA-256 of the statements of each released migration, in order. Append only: a released migration never changes. */
const RELEASED: readonly string[] = [
  'b715083ba730a4e5b05e2260872f8ae3e878fcdf29768803bdad693fc7fac947',
  'c5e29f35c83dbc7345a51b394dff20bb0aa6c78cb6622956b9595a938752b3ff',
  '11a6ee6278b846b3ec817f20b147fb4441e974e64689b7e888839bbd80c5f7a2',
  'd1db47b58f5641bd721569a4060243b889b1181d43b2be902d610784246fe41b',
  'f7ddb197cfb73026fe99755421f9ccd3b699c20fde51ad28dca36bfed626a493',
  'c6323242b8c3c8371e0a2ee6aad2cdcd200046e523cf0f792cc8e8378a8d46ad',
  'a4957e6db29f442cc6da61fb6bac765169b06e5eb4788ef8308b3325efa76464',
  '70a04c33895ed550d63cb0e8bad2b0befd55c1802d4fff7f607155c2f6b3099e',
  'b33539df6bba2ea3ce81d94b1a3a8a9b542305b1a50c24b6f2b71d5f4f785013',
  '756d2e833a93cc2294e6ff057ef39b6df7f24a60d8d5ba76f1afc77ed9ae671a',
  '1a1751eda2f9441b2d5296529fc2aa90edf0be4fb9a17d3448d3b5d7fdbd40a1',
  '61d8b0556c1446ae81e0e7297e843399ffbfd65be7338aa51c4fbed0544206d9',
  'a314d3f6cfcd11a6da63fda7e6a9be87bf02f964d6d1428037700e190519b7ea',
];

const digest = (statements: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(statements)).digest('hex');

describe('released migrations', () => {
  it('are unchanged', () => {
    expect(Object.values(RELEASES).at(-1)).toBe(RELEASED.length);
    expect(MIGRATIONS.slice(0, RELEASED.length).map((m) => digest(m.statements))).toEqual(RELEASED);
  });

  it.each(Object.entries(RELEASES))(
    'a database of %s ends with the schema of a new one',
    async (_v, from) => {
      const schemaOf = async (start: number): Promise<unknown> => {
        const driver = openSqlite(':memory:');
        try {
          expect(await migrate(driver, { target: start })).toBe(start);
          expect(await createSqlStorage(driver).migrate()).toBe(LATEST_VERSION);
          expect(await currentVersion(driver)).toBe(LATEST_VERSION);
          return await driver.all({
            sql: "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
          });
        } finally {
          await driver.close();
        }
      };
      expect(await schemaOf(from)).toEqual(await schemaOf(LATEST_VERSION));
    },
  );
});
