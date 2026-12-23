// SPDX-License-Identifier: Apache-2.0
import { type CallToolResult, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { redact } from './redact.ts';

/**
 * Stable error codes (docs/dev/tool-conventions.md, "Error codes"). They are part of the public contract: agents and
 * docs refer to them, so they are only ever added, never renamed or removed.
 */
export const ErrorCode = {
  ConfigMissing: 'LB_CONFIG_MISSING',
  ToolDisabled: 'LB_TOOL_DISABLED',
  InputInvalid: 'LB_INPUT_INVALID',
  NotFound: 'LB_NOT_FOUND',
  Ambiguous: 'LB_AMBIGUOUS',
  ScopeUnknown: 'LB_SCOPE_UNKNOWN',
  CursorInvalid: 'LB_CURSOR_INVALID',
  LimitResponseTooLarge: 'LB_LIMIT_RESPONSE_TOO_LARGE',
  BudgetExhausted: 'LB_BUDGET_EXHAUSTED',
  UpstreamAuth: 'LB_UPSTREAM_AUTH',
  UpstreamForbidden: 'LB_UPSTREAM_FORBIDDEN',
  UpstreamRateLimited: 'LB_UPSTREAM_RATE_LIMITED',
  UpstreamTimeout: 'LB_UPSTREAM_TIMEOUT',
  UpstreamUnavailable: 'LB_UPSTREAM_UNAVAILABLE',
  UpstreamRejected: 'LB_UPSTREAM_REJECTED',
  UpstreamError: 'LB_UPSTREAM_ERROR',
  Conflict: 'LB_CONFLICT',
  WriteRefused: 'LB_WRITE_REFUSED',
  WriteLimit: 'LB_WRITE_LIMIT',
  ApprovalInvalid: 'LB_APPROVAL_INVALID',
  Cancelled: 'LB_CANCELLED',
  Internal: 'LB_INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Who is at fault: the caller (fix the input), upstream (Adobe), or this server. Unknown codes count as server. */
export type FaultClass = 'caller' | 'upstream' | 'server';

const FAULT: Readonly<Record<ErrorCode, FaultClass>> = {
  LB_CONFIG_MISSING: 'caller',
  LB_TOOL_DISABLED: 'caller',
  LB_INPUT_INVALID: 'caller',
  LB_NOT_FOUND: 'caller',
  LB_AMBIGUOUS: 'caller',
  LB_SCOPE_UNKNOWN: 'caller',
  LB_CURSOR_INVALID: 'caller',
  LB_LIMIT_RESPONSE_TOO_LARGE: 'caller',
  LB_BUDGET_EXHAUSTED: 'caller',
  LB_UPSTREAM_AUTH: 'upstream',
  LB_UPSTREAM_FORBIDDEN: 'upstream',
  LB_UPSTREAM_RATE_LIMITED: 'upstream',
  LB_UPSTREAM_TIMEOUT: 'upstream',
  LB_UPSTREAM_UNAVAILABLE: 'upstream',
  LB_UPSTREAM_REJECTED: 'upstream',
  LB_UPSTREAM_ERROR: 'upstream',
  LB_CONFLICT: 'caller',
  LB_WRITE_REFUSED: 'caller',
  LB_WRITE_LIMIT: 'caller',
  LB_APPROVAL_INVALID: 'caller',
  LB_CANCELLED: 'caller',
  LB_INTERNAL: 'server',
};

export const faultClass = (code: string): FaultClass => FAULT[code as ErrorCode] ?? 'server';

export interface LbErrorOptions {
  /** What the agent (or user) can do about it. Written by us, never upstream text. */
  hint?: string;
  /** Structured details for the agent (never secrets; redacted on output). */
  details?: Record<string, unknown>;
  /**
   * The details were produced here (limits, counts, our own setting names) and hold no upstream text: shown as they
   * are. Default false: details may carry upstream text and are shown only inside the untrusted-data envelope.
   */
  localDetails?: boolean;
  cause?: unknown;
}

/** An expected, agent-actionable failure. `message` and `hint` must be safe to show to the client. */
export class LbError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly localDetails: boolean;

  constructor(code: ErrorCode, message: string, options: LbErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'LbError';
    this.code = code;
    this.hint = options.hint;
    this.details = options.details;
    this.localDetails = options.localDetails === true;
  }
}

export const isLbError = (e: unknown): e is LbError => e instanceof LbError;

/** `_meta` key carrying the error code on tool results, so clients can branch without parsing text. */
export const ERROR_META_KEY = 'livesearch-bridge/error';

/** Renders details that may contain upstream text inside the untrusted-data envelope. */
export type UntrustedRenderer = (text: string, source: string) => string;

export interface ToolErrorOptions {
  /** Without a renderer, non-local details are withheld rather than shown unwrapped (fail closed). */
  renderUntrusted?: UntrustedRenderer;
}

/**
 * Maps any thrown value to an MCP tool error result (`isError: true`, text `CODE: message`, optional `Hint:`). An
 * unexpected error never leaks its text: it becomes LB_INTERNAL with the request id as reference.
 */
export function toToolErrorResult(
  error: unknown,
  requestId: string,
  options: ToolErrorOptions = {},
): CallToolResult {
  const lb = isLbError(error)
    ? error
    : new LbError(ErrorCode.Internal, `Internal error. Reference: ${requestId}.`);
  const lines = [`${lb.code}: ${lb.message}`];
  if (lb.hint) lines.push(`Hint: ${lb.hint}`);
  if (lb.details && Object.keys(lb.details).length > 0) {
    const body = `Details: ${JSON.stringify(lb.details)}`;
    if (lb.localDetails) lines.push(body);
    else if (options.renderUntrusted) lines.push(options.renderUntrusted(body, 'error details'));
  }
  return {
    isError: true,
    content: [{ type: 'text', text: redact(lines.join('\n')) }],
    _meta: { [ERROR_META_KEY]: { code: lb.code, fault: faultClass(lb.code), requestId } },
  };
}

/**
 * A failed resource read or prompt as clients see it: caller faults are `-32602`, everything else `-32603`, with the
 * code in `error.data.code`. Messages are redacted; unknown errors never leak text.
 */
export function toProtocolError(error: unknown): ProtocolError {
  if (isLbError(error)) {
    const data: Record<string, unknown> = { code: error.code };
    if (error.hint) data['hint'] = redact(error.hint);
    return new ProtocolError(
      faultClass(error.code) === 'caller' ? ProtocolErrorCode.InvalidParams : ProtocolErrorCode.InternalError,
      redact(`${error.code}: ${error.message}${error.hint ? ` Hint: ${error.hint}` : ''}`),
      data,
    );
  }
  return new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error while handling the request.', {
    code: ErrorCode.Internal,
  });
}
