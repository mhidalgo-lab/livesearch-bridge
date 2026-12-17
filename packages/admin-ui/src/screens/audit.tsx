// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/audit` (owners and admins): who did what, newest first. Filters by user, workspace, tool or action name,
// action, outcome and day range, keyset-paged with the API's `beforeId` (the page cursor is that id). A row opens to its
// details: argument NAMES (values are never stored), the session or token, scopes, upstream requests and duration.
// Users and workspaces are shown by name from one lookup of each per page. Every string is rendered through JSX.
import type { Hono } from 'hono';
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Badge,
  Button,
  Card,
  DataTable,
  EmptyState,
  Facts,
  FormErrors,
  Layout,
  LinkButton,
  Pager,
  QueryForm,
  SelectField,
  TextField,
  Time,
} from '../components.tsx';
import { pagerLinks, readCursor, type UiKit } from '../kit.ts';
import { PICKER_SIZE, readPicker } from './shared.tsx';

const AUDIT = '/admin/audit';
const PAGE_SIZE = 50;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const NAME = /^[A-Za-z0-9_.:-]{1,100}$/;
const CODE = /^LB_[A-Z0-9_]{1,60}$/;
const DAY_MS = 86_400_000;

interface AuditItem {
  readonly id: number;
  readonly at: number;
  readonly requestId: string;
  readonly userId: string | null;
  readonly tokenId: string | null;
  readonly workspaceId: string | null;
  readonly scopes: readonly string[];
  readonly action: string;
  readonly name: string;
  readonly target: string | null;
  readonly argNames: readonly string[];
  readonly upstreamRequests: number;
  readonly durationMs: number;
  readonly outcome: string;
  readonly keyFingerprint: string | null;
  readonly sessionId: string | null;
}
interface Named {
  readonly id: string;
  readonly name: string;
}

const ACTIONS = ['tool', 'admin', 'auth'] as const;

const asItems = <T,>(body: unknown): T[] => {
  const items = (body as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as T[]) : [];
};

/** The first value of a query field, trimmed; empty when it is not there. */
const field = (q: Readonly<Record<string, string | undefined>>, key: string): string => (q[key] ?? '').trim();

export function registerAudit(ui: Hono, kit: UiKit): void {
  ui.get(
    '/audit',
    kit.page('admin', async (c, page) => {
      const q = c.req.query();
      const userId = field(q, 'user');
      const workspaceId = field(q, 'workspace');
      const tool = field(q, 'tool');
      const action = field(q, 'action');
      const outcome = field(q, 'outcome');
      const code = field(q, 'code').toUpperCase();
      const from = field(q, 'from');
      const to = field(q, 'to');

      // What the form says, kept apart from what is valid: an invalid field is reported and left out of the query.
      const problems: string[] = [];
      const params = new URLSearchParams();
      params.set('limit', String(PAGE_SIZE));
      if (/^[A-Za-z0-9_.:-]{1,64}$/.test(userId)) params.set('userId', userId);
      if (/^[A-Za-z0-9_.:-]{1,64}$/.test(workspaceId)) params.set('workspaceId', workspaceId);
      if (tool !== '') {
        // A trailing `*` asks for every name that starts with the rest (`oauth.*`: every OAuth action).
        const prefix = tool.endsWith('*') ? tool.slice(0, -1) : undefined;
        if (prefix !== undefined && prefix.length < 100 && NAME.test(prefix))
          params.set('namePrefix', prefix);
        else if (prefix === undefined && NAME.test(tool)) params.set('name', tool);
        else problems.push('The tool name has characters a tool name cannot have.');
      }
      if ((ACTIONS as readonly string[]).includes(action)) params.set('action', action);
      if (code !== '') {
        if (CODE.test(code)) params.set('outcome', code);
        else problems.push('An error code looks like LB_UPSTREAM_AUTH.');
      } else if (outcome === 'ok') params.set('outcome', 'ok');
      else if (outcome === 'errors') params.set('errorsOnly', 'true');
      for (const [key, value, offset] of [
        ['since', from, 0],
        ['until', to, DAY_MS],
      ] as const) {
        if (value === '') continue;
        const t = DAY.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
        if (Number.isNaN(t)) problems.push('Days are written YYYY-MM-DD.');
        else params.set(key, String(t + offset));
      }
      const cursor = readCursor(c);
      if (cursor !== null && /^\d{1,16}$/.test(cursor)) params.set('beforeId', cursor);

      const [rows, userList, workspaceList] = await Promise.all([
        kit.api(c, 'GET', `/admin/v1/audit?${params}`),
        readPicker<Named>(kit, c, '/admin/v1/users'),
        readPicker<Named>(kit, c, '/admin/v1/workspaces'),
      ]);
      if (rows.status === 401 || rows.status === 403) return kit.fail(c, rows, AUDIT);
      const userName = new Map(userList.map((u) => [u.id, u.name]));
      const workspaceName = new Map(workspaceList.map((w) => [w.id, w.name]));

      // The filters again, for the pager links (the same values the person typed).
      const keep: Record<string, string | undefined> = {
        user: userId,
        workspace: workspaceId,
        tool,
        action,
        outcome,
        code,
        from,
        to,
      };

      const form = (
        <Card id="audit-filters" title="Filters">
          <FormErrors message={problems[0]} />
          <QueryForm action={AUDIT} label="Audit filters">
            <SelectField
              name="user"
              label="User"
              value={userId}
              options={[
                { value: '', label: 'Anyone' },
                ...userList.map((u) => ({ value: u.id, label: u.name })),
              ]}
              hint={userList.length >= PICKER_SIZE ? 'The first 200 users, by id.' : undefined}
            />
            <SelectField
              name="workspace"
              label="Workspace"
              value={workspaceId}
              options={[
                { value: '', label: 'Any workspace' },
                ...workspaceList.map((w) => ({ value: w.id, label: w.name })),
              ]}
              hint={workspaceList.length >= PICKER_SIZE ? 'The first 200 workspaces, by id.' : undefined}
            />
            <TextField
              name="tool"
              label="Tool or action name"
              hint="Exact, for example search_products or user.create; end with * for a prefix, as in oauth.*"
              value={tool}
              maxlength={100}
              spellcheck={false}
            />
            <SelectField
              name="action"
              label="Kind"
              value={action}
              options={[
                { value: '', label: 'Any kind' },
                { value: 'tool', label: 'Tool calls' },
                { value: 'admin', label: 'Administration' },
                { value: 'auth', label: 'Sign-in' },
              ]}
            />
            <SelectField
              name="outcome"
              label="Outcome"
              value={outcome}
              options={[
                { value: '', label: 'Any outcome' },
                { value: 'ok', label: 'ok' },
                { value: 'errors', label: 'Errors only' },
              ]}
            />
            <TextField
              name="code"
              label="Error code"
              hint="Optional, for example LB_UPSTREAM_AUTH. Replaces the outcome above."
              value={code}
              maxlength={64}
              spellcheck={false}
            />
            <TextField name="from" label="From day (UTC)" hint="YYYY-MM-DD" value={from} maxlength={10} />
            <TextField name="to" label="To day (UTC)" hint="YYYY-MM-DD, included" value={to} maxlength={10} />
            <div class="actions">
              <Button>Apply filters</Button>
              <LinkButton href={AUDIT} variant="secondary">
                Clear
              </LinkButton>
            </div>
          </QueryForm>
        </Card>
      );

      if (rows.status !== 200) {
        return page.html(
          <Layout title="Audit" panel={page.panel} current={AUDIT} flash={page.flash}>
            {form}
            <EmptyState message="The audit log could not be read. Try again in a moment." />
          </Layout>,
          502,
        );
      }
      const items = asItems<AuditItem>(rows.body);
      const next = (rows.body as { nextBeforeId?: unknown } | null)?.nextBeforeId;
      const links = pagerLinks(AUDIT, { next: typeof next === 'number' ? String(next) : null }, keep);
      const newest = params.has('beforeId') ? (
        <p>
          <LinkButton href={`${AUDIT}${queryOf(keep)}`} variant="secondary">
            Back to the newest
          </LinkButton>
        </p>
      ) : null;

      return page.html(
        <Layout title="Audit" panel={page.panel} current={AUDIT} flash={page.flash}>
          <p>
            Every tool call and every change, newest first. The log keeps the names of the arguments a caller
            sent, never their values.
          </p>
          {form}
          <DataTable
            caption={`Audit rows (${items.length} on this page)`}
            rows={items}
            empty="No audit rows match these filters."
            columns={[
              { header: 'When', cell: (r) => <Time at={r.at} /> },
              { header: 'Who', cell: (r) => who(r, userName) },
              {
                header: 'Workspace',
                cell: (r) =>
                  r.workspaceId === null
                    ? '-'
                    : (workspaceName.get(r.workspaceId) ?? `${r.workspaceId} (deleted)`),
              },
              { header: 'What', cell: (r) => `${r.action}: ${r.name}` },
              {
                header: 'Outcome',
                cell: (r) => <Badge tone={r.outcome === 'ok' ? 'ok' : 'error'}>{r.outcome}</Badge>,
              },
              { header: 'Details', cell: (r) => detail(r, userName, workspaceName) },
            ]}
          />
          {newest}
          <Pager label="Audit pages" prev={null} next={links.next} />
        </Layout>,
      );
    }),
  );
}

/** `?a=b&c=d` of the non-empty values, or an empty string. */
function queryOf(params: Readonly<Record<string, string | undefined>>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, v);
  const text = q.toString();
  return text === '' ? '' : `?${text}`;
}

const who = (r: AuditItem, names: ReadonlyMap<string, string>): string => {
  if (r.userId !== null) return names.get(r.userId) ?? `${r.userId} (deleted)`;
  return r.sessionId !== null || r.tokenId !== null ? 'unknown user' : 'system';
};

function detail(
  r: AuditItem,
  userName: ReadonlyMap<string, string>,
  workspaceName: ReadonlyMap<string, string>,
): JSX.Element {
  return (
    <details class="row-detail">
      <summary>Details</summary>
      <Facts
        items={[
          ['Row', String(r.id)],
          ['Request', r.requestId],
          ['User', r.userId === null ? '-' : (userName.get(r.userId) ?? r.userId)],
          ['Workspace', r.workspaceId === null ? '-' : (workspaceName.get(r.workspaceId) ?? r.workspaceId)],
          ['Argument names', r.argNames.length === 0 ? 'none' : r.argNames.join(', ')],
          ['Scopes', r.scopes.length === 0 ? 'none' : r.scopes.join(', ')],
          ['Upstream requests', String(r.upstreamRequests)],
          ['Duration', `${r.durationMs} ms`],
          ['Session', r.sessionId === null ? '-' : r.sessionId.slice(0, 8)],
          ['Token', r.tokenId ?? '-'],
          ['Key fingerprint', r.keyFingerprint ?? '-'],
          ['Target', r.target ?? '-'],
        ]}
      />
    </details>
  );
}
