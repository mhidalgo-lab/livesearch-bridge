// SPDX-License-Identifier: Apache-2.0
// The change store in memory, with the rules every real store must keep (ADR-0021). `changeStoreContract` in
// packages/storage runs the same rules against SQLite and D1.
import {
  type ChangeRecord,
  type ChangeStore,
  type ClaimResult,
  DEFAULT_WRITES_PER_HOUR,
  STALE_CLAIM_MS,
  statusAt,
  targetKey,
  type WriteHost,
} from '../../src/index.ts';

export class MemoryChanges implements ChangeStore {
  readonly rows: Map<string, ChangeRecord> = new Map();
  /** Every audit row a claim or a decision would write. */
  readonly audit: string[] = [];
  /** Makes the audit write fail: a claim must then throw and claim nothing. */
  auditFails = false;

  async create(change: ChangeRecord, maxPending: number): Promise<'ok' | 'too_many'> {
    const waiting = [...this.rows.values()].filter(
      (c) =>
        c.requesterId === change.requesterId &&
        c.workspaceId === change.workspaceId &&
        statusAt(c, change.createdAt) === 'pending',
    );
    if (waiting.length >= maxPending) return 'too_many' as const;
    this.rows.set(change.id, change);
    return 'ok' as const;
  }
  async get(id: string): Promise<ChangeRecord | undefined> {
    return this.rows.get(id);
  }
  async list(query: Parameters<ChangeStore['list']>[0]): Promise<ChangeRecord[]> {
    return [...this.rows.values()]
      .filter((c) => c.workspaceId === query.workspaceId)
      .reverse()
      .slice(0, query.limit);
  }
  async claim(input: Parameters<ChangeStore['claim']>[0]): Promise<ClaimResult> {
    const all = [...this.rows.values()];
    for (const c of all)
      if (c.status === 'applying' && (c.decidedAt ?? 0) <= input.now - STALE_CLAIM_MS)
        this.rows.set(c.id, { ...c, status: 'unknown', finishedAt: input.now, outcome: 'LB_INTERNAL' });
    const c = this.rows.get(input.id);
    if (c === undefined || c.status !== 'pending') return 'not_pending' as const;
    if (input.via === 'elicitation' && (c.nonceHash === null || c.nonceHash !== input.nonceHash))
      return 'not_pending' as const;
    if (c.expiresAt <= input.now) return 'expired' as const;
    const key = targetKey(c.writeKey, c.target);
    if (
      [...this.rows.values()].some((o) => o.status === 'applying' && targetKey(o.writeKey, o.target) === key)
    )
      return 'busy' as const;
    const recent = all.filter((o) => o.via !== null && (o.decidedAt ?? 0) > input.now - 3_600_000);
    if (recent.length >= input.perHour) return 'rate_limited' as const;
    if (this.auditFails) throw new Error('audit write failed');
    this.audit.push(`claim ${input.via} ${c.tool}`);
    this.rows.set(c.id, {
      ...c,
      status: 'applying',
      decidedBy: input.by,
      decidedAt: input.now,
      via: input.via,
    });
    return 'ok' as const;
  }
  async finish(input: Parameters<ChangeStore['finish']>[0]): Promise<void> {
    const c = this.rows.get(input.id);
    if (c?.status === 'applying')
      this.rows.set(c.id, { ...c, status: input.status, outcome: input.outcome, finishedAt: input.now });
  }
  async reject(input: Parameters<ChangeStore['reject']>[0]): Promise<boolean> {
    const c = this.rows.get(input.id);
    if (c === undefined || c.status !== 'pending') return false;
    this.rows.set(c.id, { ...c, status: 'rejected', decidedBy: input.by, decidedAt: input.now });
    return true;
  }
}

/** A host that allows writes, like stdio's: one local person, approval through the client. */
export function testWriteHost(overrides: Partial<WriteHost> = {}): WriteHost & { store: MemoryChanges } {
  return {
    store: new MemoryChanges(),
    actor: 'local',
    workspaceId: null,
    policy: 'requester',
    prompts: true,
    perHour: DEFAULT_WRITES_PER_HOUR,
    ...overrides,
  } as WriteHost & { store: MemoryChanges };
}
