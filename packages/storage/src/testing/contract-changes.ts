// SPDX-License-Identifier: Apache-2.0
// The storage contract of the write pipeline (ADR-0021): the changes table, the atomic claim and core's ChangeStore
// over it. Every adapter must pass it. Fixtures are synthetic.
import {
  CHANGE_RETENTION_MS,
  CHANGE_TTL_MS,
  type ChangeRecord,
  STALE_CLAIM_MS,
} from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import { changeStore } from '../change-store.ts';
import { createSqlStorage } from '../sql-storage.ts';
import type { NewAuditRow, SqlDriver, Storage } from '../types.ts';

type WithStorage = (body: (s: Storage, driver: SqlDriver) => Promise<void>) => Promise<void>;

const T0 = 1_800_000_000_000;

const change = (id: string, over: Partial<ChangeRecord> = {}): ChangeRecord => ({
  id,
  createdAt: T0,
  expiresAt: T0 + CHANGE_TTL_MS,
  status: 'pending',
  requesterId: 'local',
  workspaceId: null,
  scopeName: 'shop',
  writeKey: 'key-1',
  tool: 'create_synonym_group',
  target: { kind: 'synonyms' },
  itemId: `item-${id}`,
  before: null,
  after: { id: `item-${id}`, synonyms: ['tent', 'shelter'] },
  baseHash: 'hash-1',
  live: true,
  warnings: ['Shoppers see it.'],
  preview: { title: 'live results today', columns: ['sku'], rows: [{ sku: 'TENT-2P' }] },
  undoOf: null,
  nonceHash: 'nonce-1',
  decidedBy: null,
  decidedAt: null,
  via: null,
  finishedAt: null,
  outcome: null,
  ...over,
});

const context = () => ({ requestId: 'req-change', userId: null, tokenId: null });
const auditRow = (): NewAuditRow => ({
  at: T0,
  requestId: 'req-change',
  userId: null,
  tokenId: null,
  workspaceId: null,
  scopes: ['shop'],
  action: 'admin',
  name: 'change.approve.create_synonym_group',
  target: 'c1',
  argNames: [],
  upstreamRequests: 0,
  durationMs: 0,
  outcome: 'ok',
  keyFingerprint: null,
});
const claim = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  by: 'local',
  via: 'page' as const,
  now: T0 + 1,
  perHour: 30,
  ...over,
});

export function changesContract(withStorage: WithStorage): void {
  describe('changes (ADR-0021)', () => {
    it('keeps a change as it was created, and caps the pending ones of a requester', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        expect(await store.create(change('c1'), 2)).toBe('ok');
        expect(await store.get('c1')).toEqual(change('c1'));
        expect(await store.create(change('c2', { createdAt: T0 + 1 }), 2)).toBe('ok');
        expect(await store.create(change('c3'), 2)).toBe('too_many');
        expect(await store.get('c3')).toBeUndefined();
        // Another requester and another workspace count on their own; an expired change does not count.
        expect(await store.create(change('c4', { requesterId: 'other' }), 2)).toBe('ok');
        expect(await store.create(change('c5', { workspaceId: 'w1' }), 2)).toBe('ok');
        const later = T0 + CHANGE_TTL_MS + 5;
        expect(await store.create(change('c6', { createdAt: later, expiresAt: later + 1 }), 2)).toBe('ok');
        expect((await store.list({ workspaceId: null, limit: 10 })).map((c) => c.id)).toEqual([
          'c6',
          'c2',
          'c4',
          'c1',
        ]);
      }));

    it('claims once, with its audit row, and finishes', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        await store.create(change('c1'), 20);
        const results = await Promise.all([store.claim(claim('c1')), store.claim(claim('c1'))]);
        expect(results.sort()).toEqual(['not_pending', 'ok']);
        expect(await store.get('c1')).toMatchObject({
          status: 'applying',
          decidedBy: 'local',
          decidedAt: T0 + 1,
          via: 'page',
        });
        await store.finish({ id: 'c1', status: 'applied', outcome: 'ok', now: T0 + 2 });
        expect(await store.get('c1')).toMatchObject({ status: 'applied', outcome: 'ok', finishedAt: T0 + 2 });
        const rows = (await s.queryAudit({})).map((r) => [r.name, r.target, r.scopes, r.outcome]);
        expect(rows.sort()).toEqual([
          ['change.apply.create_synonym_group', 'c1', ['shop'], 'ok'],
          ['change.approve.create_synonym_group', 'c1', ['shop'], 'ok'],
        ]);
        // Never an item's text.
        expect(JSON.stringify(await s.queryAudit({}))).not.toContain('shelter');
      }));

    it('claims nothing when the audit row cannot be written', () =>
      withStorage(async (s) => {
        await s.createChange(change('c1'), 20);
        const broken = { ...auditRow(), name: null as unknown as string };
        await expect(s.claimChange(claim('c1'), broken)).rejects.toThrow();
        expect(await s.getChange('c1')).toMatchObject({ status: 'pending', via: null, decidedAt: null });
        expect(await s.queryAudit({})).toEqual([]);
      }));

    it('refuses an expired change and a wrong or missing nonce', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        await store.create(change('c1'), 20);
        await store.create(change('c2', { nonceHash: null }), 20);
        const byElicitation = { via: 'elicitation' as const };
        expect(await store.claim(claim('c1', { ...byElicitation, nonceHash: 'other' }))).toBe('not_pending');
        expect(await store.claim(claim('c1', byElicitation))).toBe('not_pending');
        expect(await store.claim(claim('c2', { ...byElicitation, nonceHash: 'nonce-1' }))).toBe(
          'not_pending',
        );
        expect(await store.claim(claim('c1', { now: T0 + CHANGE_TTL_MS }))).toBe('expired');
        expect(await store.claim(claim('nope'))).toBe('not_pending');
        expect(await s.queryAudit({})).toEqual([]);
        expect(await store.claim(claim('c1', { ...byElicitation, nonceHash: 'nonce-1' }))).toBe('ok');
      }));

    it('holds one claim per target, and frees a claim that never finished as unknown', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        await store.create(change('c1'), 20);
        await store.create(change('c2'), 20);
        await store.create(change('c3', { writeKey: 'key-2' }), 20);
        expect(await store.claim(claim('c1'))).toBe('ok');
        expect(await store.claim(claim('c2'))).toBe('busy');
        expect(await store.claim(claim('c3'))).toBe('ok');
        expect(await store.claim(claim('c2', { now: T0 + 1 + STALE_CLAIM_MS + 1 }))).toBe('ok');
        expect(await store.get('c1')).toMatchObject({ status: 'unknown' });
        // The late finish of the freed claim changes nothing.
        await store.finish({ id: 'c1', status: 'applied', outcome: 'ok', now: T0 + STALE_CLAIM_MS + 10 });
        expect(await store.get('c1')).toMatchObject({ status: 'unknown' });
      }));

    it('counts the hourly limit over the whole table, across instances', () =>
      withStorage(async (first, driver) => {
        const second = createSqlStorage(driver);
        const a = changeStore(first, context);
        const b = changeStore(second, context);
        for (let i = 1; i <= 4; i++) await a.create(change(`c${i}`, { writeKey: `key-${i}` }), 20);
        expect(await a.claim(claim('c1', { perHour: 2 }))).toBe('ok');
        const raced = await Promise.all([
          a.claim(claim('c2', { perHour: 2 })),
          b.claim(claim('c3', { perHour: 2 })),
        ]);
        expect(raced.sort()).toEqual(['ok', 'rate_limited']);
        expect(await b.claim(claim('c4', { perHour: 2 }))).toBe('rate_limited');
      }));

    it('rejects only a pending change', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        await store.create(change('c1'), 20);
        expect(await store.reject({ id: 'c1', by: 'local', now: T0 + 1 })).toBe(true);
        expect(await store.reject({ id: 'c1', by: 'local', now: T0 + 2 })).toBe(false);
        expect(await store.claim(claim('c1'))).toBe('not_pending');
        expect(await store.get('c1')).toMatchObject({ status: 'rejected', decidedAt: T0 + 1, via: null });
        expect((await s.queryAudit({})).map((r) => r.name)).toEqual(['change.reject.create_synonym_group']);
      }));

    it('lists only the visible workspaces and scopes, a page at a time', () =>
      withStorage(async (s) => {
        for (const [id, workspaceId, scopeName, at] of [
          ['c1', 'w1', 'shop', 1],
          ['c2', 'w1', 'other', 2],
          ['c3', 'w2', 'shop', 3],
          ['c4', 'w1', 'shop', 4],
        ] as const) {
          await s.createChange(change(id, { workspaceId, scopeName, createdAt: T0 + at }), 20);
        }
        const visible = [{ workspaceId: 'w1', scopeName: 'shop' }];
        const first = await s.listChangesPage(visible, { limit: 1 });
        expect([first.items.map((c) => c.id), first.more]).toEqual([['c4'], true]);
        const next = await s.listChangesPage(visible, { limit: 1, after: `${T0 + 4}:c4` });
        expect([next.items.map((c) => c.id), next.more]).toEqual([['c1'], false]);
        const back = await s.listChangesPage(visible, { limit: 1, before: `${T0 + 1}:c1` });
        expect(back.items.map((c) => c.id)).toEqual(['c4']);
        expect((await s.listChangesPage([], {})).items).toEqual([]);
      }));

    it('purges changes by when they were last touched, a claim that never finished included', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        await store.create(change('c1'), 20);
        await store.create(change('c2', { writeKey: 'key-2' }), 20);
        expect(await store.claim(claim('c2'))).toBe('ok');
        expect(await s.purgeChanges(T0)).toBe(0);
        // Past the retention the claim is long dead: it reads as unknown and goes like any other.
        expect(await s.purgeChanges(T0 + CHANGE_RETENTION_MS + 3_600_000)).toBe(2);
        expect(await store.get('c1')).toBeUndefined();
      }));

    it('drops after a week a change nobody claimed, and keeps a claimed one for the full retention', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        await store.create(change('c1'), 20);
        await store.create(change('c2', { writeKey: 'key-2' }), 20);
        expect(await store.claim(claim('c2'))).toBe('ok');
        const week = T0 + 8 * 86_400_000;
        expect(await s.purgeChanges(week)).toBe(1);
        expect(await store.get('c1')).toBeUndefined();
        expect(await store.get('c2')).toBeDefined();
      }));

    it('lets one person create 60 changes an hour, whatever became of them', () =>
      withStorage(async (s) => {
        const store = changeStore(s, context);
        for (let i = 0; i < 60; i++) {
          expect(await store.create(change(`c${i}`), 20)).toBe('ok');
          await store.reject({ id: `c${i}`, by: change(`c${i}`).requesterId, now: T0 });
        }
        expect(await store.create(change('over'), 20)).toBe('too_many');
        const later = T0 + 3_600_000;
        expect(await store.create(change('next', { createdAt: later, expiresAt: later + 600_000 }), 20)).toBe(
          'ok',
        );
      }));
  });
}
