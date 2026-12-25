// SPDX-License-Identifier: Apache-2.0
// The write pipeline's contract (ADR-0021). A write tool returns a `ChangePlan`; the pipeline stores it as a
// `ChangeRecord`, a person approves it outside the model, and `applyChange` sends it once.

/** What a change touches. Synonyms and search rules are whole lists upstream; a category has at most one rule. */
export type ChangeTarget =
  | { readonly kind: 'synonyms' }
  | { readonly kind: 'search-rules' }
  | {
      readonly kind: 'category-rule';
      readonly categoryId: string;
      /** The service's own path (1/2/10), which `categoryRuleDetail` takes. */
      readonly path: string;
      /** The storefront path (camping/tents), for people and for browsing. Absent in changes stored before it. */
      readonly urlPath?: string;
    };

/** One synonym group or rule in the service's input shape (what a mutation sends), without null fields. */
export type WriteItem = Readonly<Record<string, unknown>>;

/** The state of a target as it was read. */
export interface TargetState {
  readonly items: readonly WriteItem[];
  /** SHA-256 of the canonical state: equal hashes mean nothing we could overwrite has changed. */
  readonly hash: string;
}

export interface ChangePlan {
  readonly target: ChangeTarget;
  /** The id of the touched item (`WriteItem.id`; for a category rule, the category id). */
  readonly itemId: string;
  /** null: the item does not exist yet. */
  readonly before: WriteItem | null;
  /** null: the item is deleted. */
  readonly after: WriteItem | null;
  /** `TargetState.hash` the plan was made from. */
  readonly baseHash: string;
  /** Shoppers see it as soon as it is approved. */
  readonly live: boolean;
  /** Our own words, shown to the model and to the person who approves. Never upstream text. */
  readonly warnings?: readonly string[];
  /** Our own words, for the model only. */
  readonly notes?: readonly string[];
  /** Extra rows, such as the live results a rule would move. Shown to the model and stored for the approval page. */
  readonly preview?: ChangePreview;
  /** The change this one undoes. */
  readonly undoOf?: string;
}

export interface ChangePreview {
  /** Our own label, e.g. "live results today". */
  readonly title: string;
  readonly columns: readonly string[];
  readonly rows: ReadonlyArray<Readonly<Record<string, string | number>>>;
}

/**
 * `applying`: claimed, a mutation may be on its way. `failed`: nothing changed. `unknown`: the outcome could not be
 * confirmed. A pending change past its expiry reads as `expired`.
 */
export type ChangeStatus = 'pending' | 'applying' | 'applied' | 'failed' | 'unknown' | 'rejected' | 'expired';
export type ApprovalVia = 'elicitation' | 'page';

export interface ChangeRecord {
  readonly id: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: ChangeStatus;
  /** The user id on the team server, `local` on stdio. */
  readonly requesterId: string;
  readonly workspaceId: string | null;
  readonly scopeName: string;
  /** `writeKey(scope)` when it was proposed: applying refuses a scope that points somewhere else now. */
  readonly writeKey: string;
  readonly tool: string;
  readonly target: ChangeTarget;
  readonly itemId: string;
  readonly before: WriteItem | null;
  readonly after: WriteItem | null;
  readonly baseHash: string;
  readonly live: boolean;
  readonly warnings: readonly string[];
  readonly preview: ChangePreview | null;
  readonly undoOf: string | null;
  /** SHA-256 of the elicitation nonce; null when elicitation may not approve it. */
  readonly nonceHash: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: number | null;
  readonly via: ApprovalVia | null;
  readonly finishedAt: number | null;
  /** `ok` or an `LB_*` code. */
  readonly outcome: string | null;
}

export interface ClaimInput {
  readonly id: string;
  readonly by: string;
  readonly via: ApprovalVia;
  readonly now: number;
  /** Claims allowed in the hour before `now`, over the whole deployment. */
  readonly perHour: number;
  /** Elicitation: must equal the stored hash. */
  readonly nonceHash?: string;
}
/** `busy`: another change of the same target is being applied. */
export type ClaimResult = 'ok' | 'not_pending' | 'expired' | 'rate_limited' | 'busy';

/**
 * Where changes live. A host binds it to the caller, so the audit rows it writes name them. `claim` is one atomic
 * step together with its audit row; when it throws, nothing may be sent.
 */
export interface ChangeStore {
  /** `too_many`: the requester already has `maxPending` changes waiting. */
  create(change: ChangeRecord, maxPending: number): Promise<'ok' | 'too_many'>;
  get(id: string): Promise<ChangeRecord | undefined>;
  /** Newest first, of one workspace (null: stdio). */
  list(query: { readonly workspaceId: string | null; readonly limit: number }): Promise<ChangeRecord[]>;
  claim(input: ClaimInput): Promise<ClaimResult>;
  finish(input: {
    readonly id: string;
    readonly status: 'applied' | 'failed' | 'unknown';
    readonly outcome: string;
    readonly now: number;
  }): Promise<void>;
  /** False when it was no longer pending. */
  reject(input: { readonly id: string; readonly by: string; readonly now: number }): Promise<boolean>;
}

/** What a host that allows writes puts in the tool context. */
export interface WriteHost {
  readonly store: ChangeStore;
  readonly actor: string;
  readonly workspaceId: string | null;
  readonly policy: 'requester' | 'second-person';
  /**
   * Whether an answer the MCP client gives counts as approval. On stdio it does. On the team server only where an owner
   * allowed it: the server cannot tell a person from a client that answers by itself, so a token then equals write access.
   */
  readonly prompts: boolean;
  readonly perHour: number;
  /** The approval page of a change (team server with the panel). Absent: elicitation is the only way. */
  readonly pageUrl?: (id: string) => string;
}

export const CHANGE_TTL_MS: number = 30 * 60 * 1000;
export const MAX_PENDING_CHANGES = 20;
export const DEFAULT_WRITES_PER_HOUR = 30;
/** A claim older than this never finished (the process died): it counts as `unknown` and frees its target. */
export const STALE_CLAIM_MS: number = 5 * 60 * 1000;
/** How long a finished change stays, and so how long it can be undone. */
export const CHANGE_RETENTION_MS: number = 90 * 24 * 60 * 60 * 1000;

/** The lock of a target: one change of it is applied at a time. */
export const targetKey = (writeKey: string, target: ChangeTarget): string =>
  `${writeKey}|${target.kind}${target.kind === 'category-rule' ? `|${target.categoryId}` : ''}`;

/** The status a person sees: a pending change past its expiry is expired, a claim that never finished is unknown. */
export function statusAt(change: ChangeRecord, now: number): ChangeStatus {
  if (change.status === 'pending' && change.expiresAt <= now) return 'expired';
  if (change.status === 'applying' && (change.decidedAt ?? 0) <= now - STALE_CLAIM_MS) return 'unknown';
  return change.status;
}
