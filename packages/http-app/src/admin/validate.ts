// SPDX-License-Identifier: Apache-2.0
// Credential validation (P3-11, ADR-0006). A storefront key is checked by running the core probe (the cheapest search:
// one upstream request, cost 1) against a scope that uses it. A credential on its own has no data space, so the check
// needs a scope: the caller names one, gives one inline, or the first scope that references the credential is used.
// The result is our own code and our own sentence; neither the key nor any upstream text is ever part of it.
import {
  type AdminCredential,
  type Clock,
  createBudget,
  DEFAULT_LIMITS,
  ErrorCode,
  type FetchLike,
  isLbError,
  LimiterPool,
  type Logger,
  probe,
  probeAdmin,
  type Random,
  type RawScope,
  ScopeSet,
  type Secret,
  type StoreScope,
  type Telemetry,
  type ToolContext,
} from '@livesearch-bridge/core';
import type { Audited, CredentialStatus, Storage } from '@livesearch-bridge/storage';

export interface CheckResult {
  readonly ok: boolean;
  readonly status: CredentialStatus;
  /** `LB_*` code of a failure; null when it worked. */
  readonly code: string | null;
  /** Our own sentence. */
  readonly message: string;
  readonly checkedAt: number;
  readonly scope: string;
  readonly productsVisible?: number;
}

/** Replaceable for tests and hosts that probe differently. */
export type ProbeFn = (key: Secret, scope: RawScope) => Promise<CheckResult>;

export interface ValidateDeps {
  readonly storage: Pick<Storage, 'setCredentialStatus'>;
  readonly probe?: ProbeFn;
  readonly fetch: FetchLike;
  readonly telemetry?: Telemetry;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  /** The loopback test endpoint (`LB_TEST_ENDPOINT`): checks go where MCP tool calls go. */
  readonly endpointOverride?: string;
}

/** A probe may retry once or twice on a transient failure; it never gets more than this many requests. */
const PROBE_BUDGET = 3;
const PROBE_TIMEOUT_MS = 15_000;

interface Outcome {
  readonly status: CredentialStatus;
  readonly code: string | null;
  readonly message: string;
}

function describe(error: unknown): Outcome {
  const code = isLbError(error) ? error.code : ErrorCode.Internal;
  switch (code) {
    case ErrorCode.UpstreamAuth:
      return {
        status: 'failed',
        code,
        message:
          'Live Search refused the credentials (HTTP 401). The environment id is probably wrong, or it does not belong to the environment (sandbox or production) the scope names.',
      };
    case ErrorCode.UpstreamForbidden:
      return {
        status: 'failed',
        code,
        message:
          'Live Search refused the key (HTTP 403). It may be revoked, mistyped, or not allowed for this environment id.',
      };
    case ErrorCode.UpstreamRejected:
      return {
        status: 'failed',
        code,
        message:
          'Live Search rejected the request. The API kind or the environment of the scope probably does not match this data space.',
      };
    case ErrorCode.UpstreamRateLimited:
      return {
        status: 'unknown',
        code,
        message:
          'Live Search is limiting requests right now, so the key could not be checked. Try again later.',
      };
    case ErrorCode.UpstreamTimeout:
    case ErrorCode.UpstreamUnavailable:
      return {
        status: 'unknown',
        code,
        message:
          'Live Search could not be reached or did not answer in time, so the key could not be checked.',
      };
    case ErrorCode.UpstreamError:
      return {
        status: 'unknown',
        code,
        message: 'Live Search answered in a way this server could not use, so the key could not be checked.',
      };
    default:
      return {
        status: 'unknown',
        code: ErrorCode.Internal,
        message: 'The check failed inside this server; see its log.',
      };
  }
}

/** The check itself: no storage. `key` is held only for the probe request. */
export async function checkKey(
  deps: Omit<ValidateDeps, 'storage'>,
  key: Secret,
  raw: RawScope,
): Promise<CheckResult> {
  const scope = {
    ...raw,
    credentialId: 'admin-check',
    ...(raw.api === 'optimizer' ? {} : { apiKey: key }),
  } as StoreScope;
  const ctx: ToolContext = Object.freeze({
    requestId: 'admin-check',
    clock: deps.clock,
    random: deps.random,
    logger: deps.logger,
    budget: createBudget(PROBE_BUDGET),
    limits: { ...DEFAULT_LIMITS, callBudget: PROBE_BUDGET, requestTimeoutMs: PROBE_TIMEOUT_MS },
    scopes: new ScopeSet([scope]),
    services: {
      fetch: deps.fetch,
      limiters: new LimiterPool(1),
      ...(deps.telemetry === undefined ? {} : { telemetry: deps.telemetry }),
    },
    grantedTools: [],
    ...(deps.endpointOverride === undefined ? {} : { endpointOverride: deps.endpointOverride }),
  });
  const checkedAt = deps.clock.now();
  try {
    // Never from the cache: the point is to reach Live Search now (and the context has none).
    const p = await probe(ctx, scope, '', [], 1, { cache: false });
    const productsVisible = p.total;
    return {
      ok: true,
      status: 'ok',
      code: null,
      message:
        productsVisible === 0
          ? 'Live Search accepted the key, but this scope sees no products. Check the store and store view codes and that catalog data is synced to this data space.'
          : 'Live Search accepted the key.',
      checkedAt,
      scope: raw.name,
      ...(productsVisible === undefined ? {} : { productsVisible }),
    };
  } catch (error) {
    const outcome = describe(error);
    if (outcome.code === ErrorCode.Internal) {
      deps.logger.error('credential check failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    return { ok: false, ...outcome, checkedAt, scope: raw.name };
  }
}

/**
 * Checks the key (a read against Live Search), then stores status, code and time on the credential together with an
 * audit row that records the result, in one batch. Used on save and on demand.
 */
export async function validateCredential(
  deps: ValidateDeps,
  credentialId: string,
  key: Secret,
  raw: RawScope,
  audited: (result: CheckResult) => Audited,
): Promise<CheckResult> {
  const result = await (deps.probe ?? ((k, r) => checkKey(deps, k, r)))(key, raw);
  await deps.storage.setCredentialStatus(
    credentialId,
    result.status,
    result.code,
    result.checkedAt,
    audited(result),
  );
  return result;
}

// ---- admin key pairs (ADR-0020)

/** Our own words for how an admin check failed; the gateway tells its failures apart only by HTTP status. */
function describeAdmin(error: unknown): Outcome {
  const code = isLbError(error) ? error.code : ErrorCode.Internal;
  switch (code) {
    case ErrorCode.UpstreamForbidden:
    case ErrorCode.UpstreamAuth:
      return {
        status: 'failed',
        code: ErrorCode.UpstreamForbidden,
        message:
          'The admin API refused the signed request (HTTP 403) and does not say why. The API key and private key may not be a pair, the gateway may not be the one this key pair was registered with, the server clock may be off, or the key pair may have been revoked.',
      };
    case ErrorCode.UpstreamRejected:
      return {
        status: 'failed',
        code,
        message:
          'The admin API accepted the signature but rejected the request. The environment id of the scope is probably wrong, or its data space belongs to the other gateway.',
      };
    default:
      return describe(error);
  }
}

/**
 * The admin check: one signed `__typename` query (`LbAdminProbe`) against the scope's data space with the key pair.
 * Reads nothing; the result is our own code and sentence.
 */
export async function checkAdminKey(
  deps: Omit<ValidateDeps, 'storage'>,
  admin: AdminCredential,
  raw: RawScope,
): Promise<CheckResult> {
  const checkedAt = deps.clock.now();
  if (raw.api === 'optimizer') {
    return {
      ok: false,
      status: 'failed',
      code: ErrorCode.InputInvalid,
      message: 'A Commerce Optimizer scope has no admin API.',
      checkedAt,
      scope: raw.name,
    };
  }
  const scope = { ...raw, credentialId: 'admin-check', admin } as StoreScope;
  const ctx: ToolContext = Object.freeze({
    requestId: 'admin-check',
    clock: deps.clock,
    random: deps.random,
    logger: deps.logger,
    budget: createBudget(PROBE_BUDGET),
    limits: { ...DEFAULT_LIMITS, callBudget: PROBE_BUDGET, requestTimeoutMs: PROBE_TIMEOUT_MS },
    scopes: new ScopeSet([scope]),
    services: {
      fetch: deps.fetch,
      limiters: new LimiterPool(1),
      ...(deps.telemetry === undefined ? {} : { telemetry: deps.telemetry }),
    },
    grantedTools: [],
    ...(deps.endpointOverride === undefined ? {} : { endpointOverride: deps.endpointOverride }),
  });
  try {
    await probeAdmin(ctx, scope);
    return {
      ok: true,
      status: 'ok',
      code: null,
      message: 'The admin API accepted the signed request.',
      checkedAt,
      scope: raw.name,
    };
  } catch (error) {
    const outcome = describeAdmin(error);
    if (outcome.code === ErrorCode.Internal) {
      deps.logger.error('admin credential check failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    return { ok: false, ...outcome, checkedAt, scope: raw.name };
  }
}

/** Checks an admin key pair and records status, code and time with the audit row in one batch. */
export async function validateAdminCredential(
  deps: ValidateDeps,
  credentialId: string,
  admin: AdminCredential,
  raw: RawScope,
  audited: (result: CheckResult) => Audited,
): Promise<CheckResult> {
  const result = await checkAdminKey(deps, admin, raw);
  await deps.storage.setCredentialStatus(
    credentialId,
    result.status,
    result.code,
    result.checkedAt,
    audited(result),
  );
  return result;
}
