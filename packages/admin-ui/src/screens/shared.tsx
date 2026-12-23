// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// What the management screens share: the shapes of admin API answers, paged reads, form-field readers, the way a
// rejected form is shown again with its values, and small renderers. Nothing here holds request state.
import type { Context } from 'hono';
import type { JSX } from 'hono/jsx/jsx-runtime';
import { Badge, FormErrors, Layout, type LayoutProps } from '../components.tsx';
import type { FlashCode } from '../flash.ts';
import { adminPath, type FormErrorSummary, formErrors, type UiKit, type VerifiedForm } from '../kit.ts';
import { htmlResponse } from '../pages.tsx';
import type { ApiResult, PanelContext } from '../types.ts';

export { adminPath };

// ---- what the admin API answers (only the fields the screens show)
export interface Page<T> {
  readonly items: readonly T[];
  readonly next: string | null;
  readonly prev: string | null;
}
export interface ApiUser {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly role: 'owner' | 'admin' | 'member';
  readonly disabled: boolean;
  readonly createdAt: number;
}
export interface ApiCheck {
  readonly ok: boolean;
  readonly status: 'unknown' | 'ok' | 'failed';
  readonly code: string | null;
  readonly message: string;
  readonly productsVisible?: number;
}
export interface ApiCredential {
  readonly id: string;
  readonly name: string;
  readonly kind: 'storefront-key' | 'admin-key-pair';
  readonly gateway: 'production' | 'sandbox' | null;
  readonly hint: string;
  readonly status: 'unknown' | 'ok' | 'failed';
  readonly statusCode: string | null;
  readonly checkedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface ApiScope {
  readonly id: string;
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly credentialId: string | null;
  readonly adminCredentialId: string | null;
  /** Writes allowed on this scope (ADR-0021): owners only. */
  readonly adminWrites?: boolean;
  readonly updatedAt: number;
}
export interface ApiWorkspace {
  readonly id: string;
  readonly name: string;
  readonly mode: 'stored' | 'pass-through';
  readonly groups: readonly string[];
  readonly tools: readonly string[] | null;
  readonly callBudget: number;
  readonly dailyQuota: number | null;
  readonly defaultScope: string | null;
  readonly memberScopes?: boolean;
  readonly disabled: boolean;
  readonly scopes: readonly string[];
  /** Who approves a proposed change (ADR-0021): owners only. */
  readonly writePolicy?: WritePolicy;
}
export type WritePolicy = 'off' | 'requester' | 'requester-prompt' | 'second-person';
export type ChangeStatus = 'pending' | 'applying' | 'applied' | 'failed' | 'unknown' | 'rejected' | 'expired';
/** A proposed change (ADR-0021). `item`, `diff` values and preview rows are upstream text: untrusted. */
export interface ApiChange {
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly scopeName: string;
  readonly storeView: string;
  readonly tool: string;
  readonly title: string;
  readonly item: string;
  readonly live: boolean;
  readonly status: ChangeStatus;
  readonly warnings: readonly string[];
  readonly diff: readonly { readonly field: string; readonly before: string; readonly after: string }[];
  readonly unchanged: readonly { readonly field: string; readonly value: string }[];
  readonly preview: {
    readonly title: string;
    readonly columns: readonly string[];
    readonly rows: readonly Readonly<Record<string, string | number>>[];
  } | null;
  readonly requesterId: string;
  readonly requesterName: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedByName: string | null;
  readonly decidedAt: number | null;
  readonly via: 'elicitation' | 'page' | null;
  readonly finishedAt: number | null;
  readonly outcome: string | null;
  readonly undoOf: string | null;
  readonly canApprove: boolean;
  readonly canReject: boolean;
  readonly blockedReason:
    | 'status'
    | 'expired'
    | 'session'
    | 'scope-moved'
    | 'second-person'
    | 'access'
    | null;
}
export interface ApiGrant {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly scopes: readonly string[] | null;
  readonly groups: readonly string[] | null;
  readonly tools: readonly string[] | null;
  readonly callBudget: number | null;
  readonly dailyQuota: number | null;
  readonly userName?: string;
  readonly workspaceName?: string;
}
export interface ApiToken {
  readonly id: string;
  readonly userId: string;
  readonly userName?: string;
  readonly name: string;
  readonly scope: 'mcp' | 'admin';
  readonly prefix: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}
export interface ApiSession {
  readonly id: string;
  readonly provider: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly expiresAt: number;
  readonly current: boolean;
}
export interface ApiIdentity {
  readonly id: string;
  readonly provider: string;
  readonly createdAt: number;
}

export interface ApiConnection {
  readonly id: string;
  readonly userId: string;
  readonly userName: string;
  readonly userRole: 'owner' | 'admin' | 'member';
  readonly clientId: string;
  readonly clientKind: 'cimd' | 'dcr';
  /** What the client calls itself: untrusted text. */
  readonly clientName: string | null;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly revokedReason: string | null;
}
export interface ApiOAuthClient {
  readonly id: string;
  readonly kind: 'cimd' | 'dcr';
  /** What the client calls itself: untrusted text. */
  readonly name: string | null;
  readonly redirectUris: readonly string[];
  readonly authMethod: string;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly liveConnections: number;
  /** A registered client nobody approved yet. */
  readonly pending: boolean;
}
export interface ApiOAuthSettings {
  readonly enabled: boolean;
  readonly metadataHosts: 'any' | readonly string[];
  readonly dcr: boolean;
  readonly pendingClients: number;
}

/** Page size of every panel table (the API allows up to 200). */
export const PAGE_SIZE = 25;
/** Rows of a picker (a select of users or credentials): one bounded read, the API's largest page. */
export const PICKER_SIZE = 200;

// ---- reads
const asRecord = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};

/** `/admin/v1/...` path plus a query string of the defined, non-empty params. */
export function withQuery(
  path: string,
  params: Readonly<Record<string, string | number | null | undefined>>,
): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const text = q.toString();
  return text === '' ? path : `${path}?${text}`;
}

/** One page of a list, or the response to send when the API refused (`back` is where a refusal returns to). */
export async function readPage<T>(
  kit: UiKit,
  c: Context,
  path: string,
  params: Readonly<Record<string, string | number | null | undefined>>,
  back: string,
): Promise<Page<T> | Response> {
  const result = await kit.api(c, 'GET', withQuery(path, { limit: PAGE_SIZE, ...params }));
  if (result.status !== 200) return kit.fail(c, result, back);
  const body = asRecord(result.body);
  const items = Array.isArray(body['items']) ? (body['items'] as T[]) : [];
  return {
    items,
    // Sessions answer `nextCursor` (and no `prev`).
    next:
      typeof body['next'] === 'string'
        ? body['next']
        : typeof body['nextCursor'] === 'string'
          ? body['nextCursor']
          : null,
    prev: typeof body['prev'] === 'string' ? body['prev'] : null,
  };
}

/** One record, or the response to send. */
export async function readOne<T>(kit: UiKit, c: Context, path: string, back: string): Promise<T | Response> {
  const result = await kit.api(c, 'GET', path);
  if (result.status !== 200) return kit.fail(c, result, back);
  return result.body as T;
}

/** A picker's rows (up to {@link PICKER_SIZE}); an empty list when the read fails (the page itself still works). */
export async function readPicker<T>(kit: UiKit, c: Context, path: string): Promise<readonly T[]> {
  const result = await kit.api(c, 'GET', withQuery(path, { limit: PICKER_SIZE }));
  const items = asRecord(result.body)['items'];
  return result.status === 200 && Array.isArray(items) ? (items as T[]) : [];
}

export const bodyOf = <T,>(result: ApiResult): T => result.body as T;

// ---- form fields
/** A trimmed text field, or '' when missing. */
export const field = (form: VerifiedForm, name: string): string => (form.fields.get(name) ?? '').trim();
/** A text field, or undefined when it is blank. */
export const optional = (form: VerifiedForm, name: string): string | undefined => {
  const v = field(form, name);
  return v === '' ? undefined : v;
};
/** A whole number field: undefined when blank, NaN-safe (anything else becomes `null`, which the API rejects). */
export function whole(form: VerifiedForm, name: string): number | null | undefined {
  const v = field(form, name);
  if (v === '') return undefined;
  return /^\d{1,12}$/.test(v) ? Number(v) : null;
}
/** Names listed one per line or separated by commas or spaces. */
export function names(form: VerifiedForm, name: string): string[] {
  return [
    ...new Set(
      (form.fields.get(name) ?? '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    ),
  ];
}
/** The values of a checkbox group. */
export const checked = (form: VerifiedForm, name: string): string[] => [...new Set(form.fields.getAll(name))];
/** Whether the form carries `confirm=yes` (a destructive action asked for twice). */
export const confirmed = (form: VerifiedForm): boolean => form.fields.get('confirm') === 'yes';
/** `Name=Value` lines (policies, customer group names) as a record, or null when a line is not of that form. */
export function pairs(form: VerifiedForm, name: string): Record<string, string> | null | undefined {
  const text = (form.fields.get(name) ?? '').trim();
  if (text === '') return undefined;
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (l === '') continue;
    const at = l.indexOf('=');
    if (at < 1) return null;
    out[l.slice(0, at).trim()] = l.slice(at + 1).trim();
  }
  return out;
}

// ---- answers
/**
 * The answer to a form the API refused. A rejected input (400, 409) shows the form again with the API's own message and
 * the submitted values (`render` gets the summary); anything else goes through `kit.fail` (re-authentication, sign-in,
 * a flash on `back`).
 */
export function rejected(
  kit: UiKit,
  c: Context,
  result: ApiResult,
  back: string,
  render: (summary: FormErrorSummary) => JSX.Element,
): Response {
  const summary = result.status === 400 || result.status === 409 ? formErrors(result.body) : null;
  return summary === null ? kit.fail(c, result, back) : htmlResponse(render(summary), 400);
}

/** The flash that tells how a credential check went. */
export function checkFlash(check: ApiCheck | null | undefined, fallback: FlashCode): FlashCode {
  if (check === null || check === undefined) return fallback;
  if (check.ok) return check.productsVisible === 0 ? 'check_empty' : 'check_ok';
  switch (check.code) {
    case 'LB_UPSTREAM_AUTH':
      return 'check_auth';
    case 'LB_UPSTREAM_FORBIDDEN':
      return 'check_forbidden';
    case 'LB_UPSTREAM_REJECTED':
      return 'check_rejected';
    case 'LB_UPSTREAM_RATE_LIMITED':
    case 'LB_UPSTREAM_TIMEOUT':
    case 'LB_UPSTREAM_UNAVAILABLE':
      return 'check_unreachable';
    default:
      return 'check_failed';
  }
}

// ---- renderers
export function StatusBadge(props: { readonly status: 'unknown' | 'ok' | 'failed' }): JSX.Element {
  return (
    <Badge tone={props.status === 'ok' ? 'ok' : props.status === 'failed' ? 'error' : 'muted'}>
      {props.status}
    </Badge>
  );
}

export const RoleBadge = (props: { readonly role: string }): JSX.Element => (
  <Badge tone={props.role === 'member' ? 'muted' : 'info'}>{props.role}</Badge>
);

/** A page of the panel with the usual frame. */
export function Screen(
  props: Omit<LayoutProps, 'panel'> & {
    readonly panel: PanelContext;
    readonly errors?: FormErrorSummary | null | undefined;
  },
): JSX.Element {
  const { errors, children, ...layout } = props;
  return (
    <Layout {...layout}>
      <FormErrors message={errors?.message} />
      {children}
    </Layout>
  );
}

/** The host of a client metadata document URL, or null when it is not a URL. */
export function clientHost(clientId: string): string | null {
  try {
    return new URL(clientId).host || null;
  } catch {
    return null;
  }
}

/**
 * An OAuth client for a table cell: its own name (untrusted, escaped, cut to 100 characters) and what the server knows
 * for sure about it: the host of its metadata document, or that it registered itself here.
 */
export function ClientLabel(props: {
  readonly name: string | null;
  readonly id: string;
  readonly kind: 'cimd' | 'dcr';
}): JSX.Element {
  const host = props.kind === 'cimd' ? clientHost(props.id) : null;
  const name = props.name === null || props.name === '' ? null : props.name.slice(0, 100);
  return (
    <span>
      {name ?? 'Unnamed app'}{' '}
      <span class="hint">{host !== null ? `(from ${host})` : '(registered here)'}</span>
    </span>
  );
}
export const clientLabel = (name: string | null, id: string, kind: 'cimd' | 'dcr'): JSX.Element => (
  <ClientLabel name={name} id={id} kind={kind} />
);

/** Text of a list of names for a table cell: all of them, or a dash. */
export const listText = (items: readonly string[] | null | undefined, whenNull = 'all'): string =>
  items === null || items === undefined ? whenNull : items.length === 0 ? 'none' : items.join(', ');
