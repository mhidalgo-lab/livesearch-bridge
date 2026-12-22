// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/changes` (every signed-in role; the admin API decides what each person sees) and `/admin/changes/{id}`, the
// approval page (ADR-0021). The page must let a person decide correctly: the whole difference, never shortened, whether
// shoppers see it at once, and in plain words why it cannot be approved. Item text is the store's and therefore
// untrusted: text only, never a link, each quoted value isolated so it cannot reorder what is around it.
import type { Context, Hono } from 'hono';
import type { Child } from 'hono/jsx';
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Badge,
  type BadgeTone,
  Button,
  Card,
  ConfirmAction,
  DataTable,
  EmptyState,
  Facts,
  Form,
  Pager,
  QueryForm,
  SelectField,
  Time,
} from '../components.tsx';
import type { FlashCode } from '../flash.ts';
import { adminPath, needsReauth, pagerLinks, readCursor, type UiKit, type VerifiedForm } from '../kit.ts';
import type { ApiResult, PanelContext } from '../types.ts';
import {
  type ApiChange,
  type ApiWorkspace,
  type ChangeStatus,
  confirmed,
  PAGE_SIZE,
  readOne,
  readPicker,
  Screen,
  withQuery,
} from './shared.tsx';

const BASE = '/admin/changes';
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const changeHref = (id: string): string => `${BASE}/${encodeURIComponent(id)}`;

/** Control and format characters (direction marks, zero width) shown as codes. Core already did it for diff values. */
const reveal = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => `\\u{${(c.codePointAt(0) as number).toString(16).toUpperCase()}}`);

/** A quoted value as core writes it, with its escapes. */
const QUOTED = /("(?:\\.|[^"\\])*")/;

/**
 * Text from the store. The whole of it is isolated and left to right, and each quoted value inside is isolated again,
 * so right-to-left words in one value cannot swap places with the next one.
 */
function Untrusted(props: { readonly text: string | number }): JSX.Element {
  const parts = reveal(String(props.text)).split(QUOTED);
  return (
    <bdi class="untrusted" dir="ltr">
      {parts.map((part, i) => (i % 2 === 1 ? <bdi>{part}</bdi> : part))}
    </bdi>
  );
}

/** A name somebody typed (a person, workspace or scope): isolated, not monospaced. */
const Name = (props: { readonly text: string }): JSX.Element => <bdi>{reveal(props.text)}</bdi>;

const STATUS: Readonly<Record<ChangeStatus, { word: string; tone: BadgeTone }>> = Object.freeze({
  pending: { word: 'pending', tone: 'info' },
  applying: { word: 'applying', tone: 'info' },
  applied: { word: 'applied', tone: 'ok' },
  failed: { word: 'failed', tone: 'error' },
  unknown: { word: 'outcome unknown', tone: 'error' },
  rejected: { word: 'rejected', tone: 'muted' },
  expired: { word: 'expired', tone: 'muted' },
});

function StatusWord(props: { readonly status: ChangeStatus }): JSX.Element {
  const s = STATUS[props.status] ?? STATUS.unknown;
  return <Badge tone={s.tone}>{s.word}</Badge>;
}

const when = (at: number | null): Child =>
  typeof at === 'number' && Number.isFinite(at) ? <Time at={at} /> : 'not known';

/** What a change of an existing item leaves as it is: a status change says little without the rule's own words. */
function Unchanged(props: { readonly change: ApiChange }): JSX.Element | null {
  const rows = props.change.unchanged ?? [];
  if (rows.length === 0) return null;
  return (
    <table class="diff">
      <caption>Unchanged</caption>
      <thead>
        <tr>
          <th scope="col">Field</th>
          <th scope="col">Value</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr>
            <th scope="row">{r.field}</th>
            <td>
              <Untrusted text={r.value} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Whether shoppers see it, in words that fit where the change stands. */
function LiveStatement(props: { readonly change: ApiChange }): JSX.Element {
  const { live, status } = props.change;
  const open = status === 'pending';
  let text: string;
  if (live) {
    text = open
      ? 'LIVE: approving puts this in front of shoppers, at once or when its schedule starts.'
      : 'LIVE change: once applied, it is in front of shoppers, at once or when its schedule starts.';
  } else {
    text = open
      ? 'Not live: shoppers see no difference until the rule is enabled, which needs another approval.'
      : 'Not a live change: shoppers see no difference until the rule is enabled, which needs another approval.';
  }
  return (
    <div class={live ? 'live-statement' : 'live-statement not-live'}>
      <p>{text}</p>
    </div>
  );
}

/** Where a change that is no longer waiting stands. */
function Outcome(props: { readonly change: ApiChange }): JSX.Element | null {
  const c = props.change;
  if (c.status === 'pending') return null;
  const text: Readonly<Record<Exclude<ChangeStatus, 'pending'>, string>> = {
    applying: 'It was approved and is being sent. Reload this page to see the result.',
    applied: 'It was approved and applied.',
    failed:
      c.outcome === 'LB_CONFLICT'
        ? 'Nothing was changed: the store was changed by somebody else after this was proposed. Ask for a new proposal.'
        : 'Nothing was changed.',
    unknown:
      'The outcome could not be confirmed: the change may or may not have been made. Check the current state in the store before repeating it. Repeating it without checking can overwrite newer work.',
    rejected: 'It was rejected. Nothing was changed.',
    expired: 'It expired before anybody approved it. Nothing was changed. Ask for a new proposal.',
  };
  const bad = c.status === 'unknown' || c.status === 'failed';
  return (
    <Card id="outcome" title="Outcome">
      <div class={bad ? 'form-errors' : undefined} role={bad ? 'alert' : undefined}>
        <p>{text[c.status] ?? text.unknown}</p>
      </div>
      <Facts
        items={[
          ...(c.decidedByName === null
            ? []
            : [['Decided by', <Name text={c.decidedByName} />] as [string, Child]]),
          ...(c.decidedAt === null ? [] : [['Decided at', when(c.decidedAt)] as [string, Child]]),
          ...(c.via === null
            ? []
            : [
                ['Approved through', c.via === 'page' ? 'this panel' : 'a prompt in the AI client'] as [
                  string,
                  Child,
                ],
              ]),
          ...(c.finishedAt === null ? [] : [['Finished at', when(c.finishedAt)] as [string, Child]]),
          ...(c.outcome === null ? [] : [['Result code', <code>{c.outcome}</code>] as [string, Child]]),
        ]}
      />
    </Card>
  );
}

/** Why this person cannot approve, in plain words. */
function blockedText(c: ApiChange): string {
  if (c.status === 'expired' || c.blockedReason === 'expired')
    return 'This change has expired, so it can no longer be approved. Ask for a new proposal.';
  if (c.status !== 'pending' || c.blockedReason === 'status')
    return 'This change was already decided, so there is nothing left to approve.';
  if (c.blockedReason === 'session')
    return 'You signed in with a token, and a token is not proof that a person is here. Sign in another way to approve it; you can still reject it.';
  if (c.blockedReason === 'scope-moved')
    return 'The scope of this change points somewhere else now than when it was proposed. Reject it and ask for a new proposal.';
  if (c.blockedReason === 'second-person')
    return 'This workspace needs a second person: somebody other than the one who asked must approve it.';
  if (c.blockedReason === 'access')
    return 'You do not have access to approve it: that needs the writes group and this scope in this workspace.';
  return 'You cannot approve this change.';
}

function Diff(props: { readonly change: ApiChange }): JSX.Element {
  const rows = props.change.diff;
  if (rows.length === 0) return <p>The server listed no differences, so this cannot be approved here.</p>;
  const value = (text: string): Child =>
    text === '' ? <em class="muted">not set</em> : <Untrusted text={text} />;
  return (
    <table class="diff">
      <caption>Every difference, in full</caption>
      <thead>
        <tr>
          <th scope="col">Field</th>
          <th scope="col">Before</th>
          <th scope="col">After</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr>
            <th scope="row">{r.field}</th>
            <td>{value(r.before)}</td>
            <td>{value(r.after)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Decision(props: { readonly panel: PanelContext; readonly change: ApiChange }): JSX.Element {
  const { panel, change: c } = props;
  const here = changeHref(c.id);
  const pending = c.status === 'pending';
  const approve = pending && c.canApprove && c.diff.length > 0;
  const reject = pending && c.canReject;
  return (
    <Card id="decide" title="Decide">
      {approve ? (
        <>
          <p>
            Read the whole difference above first. Approving needs a sign-in from the last 10 minutes
            {panel.recentAuth ? '.' : ': you will be asked to sign in again, then brought back here.'}
          </p>
          {c.live ? (
            <ConfirmAction
              action={`${here}/approve`}
              csrf={panel.csrfToken}
              summary="Approve this live change"
              confirm="Approve and make it live"
            >
              <p>Shoppers see it at once, or when its schedule starts.</p>
            </ConfirmAction>
          ) : (
            <Form action={`${here}/approve`} csrf={panel.csrfToken} label="Approve the change">
              <Button>Approve</Button>
            </Form>
          )}
        </>
      ) : c.diff.length > 0 || !pending ? (
        <p>{blockedText(c)}</p>
      ) : null}
      {reject ? (
        <Form action={`${here}/reject`} csrf={panel.csrfToken} label="Reject the change">
          <p>Rejecting changes nothing in the store.</p>
          <Button variant="secondary">Reject</Button>
        </Form>
      ) : null}
    </Card>
  );
}

function ChangeScreen(props: {
  readonly panel: PanelContext;
  readonly change: ApiChange;
  readonly flash: Parameters<typeof Screen>[0]['flash'];
}): JSX.Element {
  const { panel, change: c } = props;
  return (
    <Screen title={c.title} panel={panel} current={BASE} flash={props.flash}>
      <LiveStatement change={c} />
      {c.warnings.length === 0 ? null : (
        <Card id="warnings" title="Warnings">
          <ul>
            {c.warnings.map((w) => (
              <li>{w}</li>
            ))}
          </ul>
        </Card>
      )}
      <Outcome change={c} />
      <Card id="facts" title="Overview">
        <Facts
          items={[
            ['Status', <StatusWord status={c.status} />],
            ['Item', <Untrusted text={c.item} />],
            ['Workspace', <Name text={c.workspaceName} />],
            ['Scope', <Name text={c.scopeName} />],
            ['Store view', <Name text={c.storeView} />],
            ['Tool', <code>{c.tool}</code>],
            ['Asked by', <Name text={c.requesterName} />],
            ['Asked at', when(c.createdAt)],
            [c.status === 'pending' ? 'Expires' : 'Expiry', when(c.expiresAt)],
            ...(c.undoOf === null
              ? []
              : [['Undoes', <a href={changeHref(c.undoOf)}>an earlier change</a>] as [string, Child]]),
          ]}
        />
      </Card>
      <Card id="difference" title="Difference">
        <Diff change={c} />
        <Unchanged change={c} />
      </Card>
      {c.preview === null ? null : (
        <Card id="preview" title="Preview">
          <p>As read when the change was proposed.</p>
          <DataTable<Readonly<Record<string, string | number>>>
            caption={c.preview.title}
            empty="No rows."
            rows={c.preview.rows}
            columns={c.preview.columns.map((name) => ({
              header: name,
              cell: (row) => <Untrusted text={row[name] ?? ''} />,
            }))}
          />
        </Card>
      )}
      <Decision panel={panel} change={c} />
      <p>
        <a href={BASE}>Back to changes</a>
      </p>
    </Screen>
  );
}

/** The flash after an approval, from what the API says happened. Anything unclear counts as unknown. */
function approvedFlash(body: unknown): FlashCode {
  const status = (body as { status?: unknown } | null)?.status;
  if (status === 'applied') return 'change_applied';
  if (status === 'failed') return 'change_failed';
  return 'change_unknown';
}

/**
 * The answer to a refused decision. After an approval a server error does not mean "nothing changed": the change may
 * already be on its way.
 */
function refused(kit: UiKit, c: Context, result: ApiResult, back: string, approving: boolean): Response {
  if (needsReauth(result)) return kit.fail(c, result, back);
  if (result.status === 409) return kit.redirect(back, 'change_conflict');
  if (result.status === 429) return kit.redirect(back, 'change_limited');
  if (approving && result.status >= 500) return kit.redirect(back, 'change_unknown');
  return kit.fail(c, result, back);
}

export function registerChanges(ui: Hono, kit: UiKit): void {
  ui.get(
    '/changes',
    kit.page('member', async (c, page) => {
      const wanted = c.req.query('workspaceId');
      const workspaceId = wanted !== undefined && ID.test(wanted) ? wanted : undefined;
      const result = await kit.api(
        c,
        'GET',
        withQuery('/admin/v1/changes', { limit: PAGE_SIZE, workspaceId, cursor: readCursor(c) }),
      );
      // A person without the writes group anywhere may be refused: for them there is nothing to show.
      const none = result.status === 403 && !needsReauth(result);
      if (result.status !== 200 && !none) return kit.fail(c, result, '/admin');
      const body = (none ? {} : result.body) as { items?: unknown; next?: unknown; prev?: unknown } | null;
      const items = Array.isArray(body?.items) ? (body.items as ApiChange[]) : [];
      const cursor = (v: unknown): string | null => (typeof v === 'string' ? v : null);
      const workspaces =
        page.panel.viewer.role === 'member'
          ? []
          : await readPicker<ApiWorkspace>(kit, c, '/admin/v1/workspaces');
      return page.html(
        <Screen title="Changes" panel={page.panel} current={BASE} flash={page.flash}>
          <p>
            Changes to synonyms and merchandising rules that assistants proposed, newest first. Nothing is
            sent to the store until a person approves it.
          </p>
          {workspaces.length === 0 ? null : (
            <QueryForm action={BASE} label="Filter changes">
              <SelectField
                name="workspaceId"
                label="Workspace"
                value={workspaceId ?? ''}
                options={[
                  { value: '', label: 'All workspaces' },
                  ...workspaces.map((w) => ({ value: w.id, label: w.name })),
                ]}
              />
              <div class="field">
                <Button variant="secondary">Show</Button>
              </div>
            </QueryForm>
          )}
          {workspaceId === undefined ? null : (
            <p>
              <a href={BASE}>Show all workspaces</a>
            </p>
          )}
          {items.length === 0 ? (
            <EmptyState message="No changes to show. They appear here when an assistant proposes one in a workspace where you have the writes group." />
          ) : (
            <DataTable<ApiChange>
              caption="Changes"
              empty="No changes."
              rows={items}
              columns={[
                { header: 'Change', cell: (x) => <a href={changeHref(x.id)}>{x.title}</a> },
                { header: 'Item', cell: (x) => <Untrusted text={x.item} /> },
                { header: 'Status', cell: (x) => <StatusWord status={x.status} /> },
                { header: 'Effect', cell: (x) => (x.live ? <strong>live</strong> : 'not live') },
                {
                  header: 'Workspace',
                  cell: (x) => (
                    <a href={`${BASE}?workspaceId=${encodeURIComponent(x.workspaceId)}`}>
                      <Name text={x.workspaceName} />
                    </a>
                  ),
                },
                { header: 'Scope', cell: (x) => <Name text={x.scopeName} /> },
                { header: 'Asked by', cell: (x) => <Name text={x.requesterName} /> },
                { header: 'Asked at', cell: (x) => when(x.createdAt) },
              ]}
            />
          )}
          <Pager
            label="Changes pages"
            {...pagerLinks(BASE, { next: cursor(body?.next), prev: cursor(body?.prev) }, { workspaceId })}
          />
        </Screen>,
      );
    }),
  );

  const read = (c: Context, id: string): Promise<ApiChange | Response> =>
    readOne<ApiChange>(kit, c, adminPath`/admin/v1/changes/${id}`, BASE);

  ui.get(
    '/changes/:id',
    kit.page('member', async (c, page) => {
      const change = await read(c, c.req.param('id') ?? '');
      if (change instanceof Response) return change;
      return page.html(<ChangeScreen panel={page.panel} change={change} flash={page.flash} />);
    }),
  );

  const post = (c: Context, form: VerifiedForm, id: string, action: 'approve' | 'reject') =>
    kit.api(
      c,
      'POST',
      action === 'approve'
        ? adminPath`/admin/v1/changes/${id}/approve`
        : adminPath`/admin/v1/changes/${id}/reject`,
      undefined,
      form,
    );

  ui.post(
    '/changes/:id/approve',
    kit.form('member', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = changeHref(id);
      const change = await read(c, id);
      if (change instanceof Response) return change;
      // A live change is asked for twice; without the second step nothing is approved.
      if (change.live && !confirmed(form)) return kit.redirect(back);
      let result: ApiResult;
      try {
        result = await post(c, form, id, 'approve');
      } catch {
        return kit.redirect(back, 'change_unknown');
      }
      if (result.status !== 200) return refused(kit, c, result, back, true);
      return kit.redirect(back, approvedFlash(result.body));
    }),
  );

  ui.post(
    '/changes/:id/reject',
    kit.form('member', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const back = changeHref(id);
      const result = await post(c, form, id, 'reject');
      if (result.status !== 200) return refused(kit, c, result, back, false);
      return kit.redirect(back, 'change_rejected');
    }),
  );
}
