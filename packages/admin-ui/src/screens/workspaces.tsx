// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/workspaces` and `/admin/grants`: what each workspace serves (mode, groups, tools, budgets, scopes) and who may
// use it (grants, optionally narrowed). Every change goes through the admin API, which checks the rules.
import type { Hono } from 'hono';
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Button,
  Card,
  Checkbox,
  ConfirmAction,
  DataTable,
  Facts,
  Form,
  LinkButton,
  Pager,
  RadioGroup,
  SelectField,
  TextAreaField,
  TextField,
} from '../components.tsx';
import {
  adminPath,
  type FormErrorSummary,
  pagerLinks,
  readCursor,
  type UiKit,
  type VerifiedForm,
} from '../kit.ts';
import type { PanelContext } from '../types.ts';
import {
  type ApiGrant,
  type ApiIdentity,
  type ApiUser,
  type ApiWorkspace,
  bodyOf,
  checked,
  confirmed,
  field,
  listText,
  names,
  optional,
  readOne,
  readPage,
  readPicker,
  rejected,
  Screen,
  type WritePolicy,
  whole,
} from './shared.tsx';

const BASE = '/admin/workspaces';
const wsHref = (id: string): string => `${BASE}/${encodeURIComponent(id)}`;
/** Groups every role may give (`admin` and `writes` are the owner's, see GroupBoxes); the admin API checks again. */
const WORKSPACE_GROUPS: readonly { value: string; label: string }[] = [
  { value: 'core', label: 'core: server and scope information' },
  { value: 'search', label: 'search: product search and facets' },
  { value: 'catalog', label: 'catalog: products and categories' },
  { value: 'diagnostics', label: 'diagnostics: checks on the data space' },
];

/** The groups only an owner gives (ADR-0020, ADR-0021). */
const OWNER_GROUPS: readonly { value: 'admin' | 'writes'; label: string }[] = [
  {
    value: 'admin',
    label:
      "admin: read the store's search configuration and analytics (owner only; needs an admin key pair on a scope)",
  },
  {
    value: 'writes',
    label:
      'writes: can propose and approve changes to synonyms and merchandising rules (owner only; also needs the write policy and a scope that allows writes)',
  },
];

/**
 * The tool group boxes. `admin` and `writes` are the owner's to give: an owner gets a box for each; an administrator
 * gets none, but a workspace or grant that already has one keeps it (a hidden field), so saving the form never drops it.
 */
function GroupBoxes(props: {
  readonly selected: readonly string[];
  readonly legend: string;
  readonly role: string;
  /** The owner-only groups on offer here; a grant offers those of its workspace. Default: all. */
  readonly offered?: readonly string[];
}): JSX.Element {
  return (
    <fieldset class="field">
      <legend>{props.legend}</legend>
      {WORKSPACE_GROUPS.map((g) => (
        <Checkbox
          name="groups"
          id={`groups-${g.value}`}
          value={g.value}
          label={g.label}
          checked={props.selected.includes(g.value)}
        />
      ))}
      {OWNER_GROUPS.map((g) => {
        const has = props.selected.includes(g.value);
        if (props.offered !== undefined && !props.offered.includes(g.value) && !has) return null;
        if (props.role === 'owner')
          return (
            <Checkbox name="groups" id={`groups-${g.value}`} value={g.value} label={g.label} checked={has} />
          );
        return has ? (
          <>
            <input type="hidden" name="groups" value={g.value} />
            <p class="hint">{`The ${g.value} group is on; only an owner can change it.`}</p>
          </>
        ) : null;
      })}
    </fieldset>
  );
}

const WRITE_POLICIES: readonly { value: WritePolicy; label: string }[] = [
  { value: 'off', label: 'Off: nothing can be changed' },
  { value: 'requester', label: 'The person who asked approves, on the panel page' },
  { value: 'requester-prompt', label: "The person who asked approves, on the page or in their app's prompt" },
  { value: 'second-person', label: 'A second person approves' },
];
const policyText = (policy: WritePolicy | undefined): string =>
  WRITE_POLICIES.find((p) => p.value === (policy ?? 'off'))?.label ?? 'Off: nothing can be changed';

const MEMBER_SCOPES_HINT =
  'Their audit and quota still count against this workspace. Stored workspaces only.';

function MemberScopesBox(props: { readonly checked: boolean }): JSX.Element {
  return (
    <Checkbox
      name="memberScopes"
      label="Members may bring their own scopes"
      checked={props.checked}
      hint={MEMBER_SCOPES_HINT}
    />
  );
}

/** Whole-number field value for the API: undefined when blank, null when not a number (the API refuses it). */
const numberOf = (form: VerifiedForm, name: string): number | null | undefined => whole(form, name);

type Values = Readonly<Record<string, string>>;
const valuesOfForm = (form: VerifiedForm): Values => Object.fromEntries(form.fields.entries());

export function registerWorkspaces(ui: Hono, kit: UiKit): void {
  // ---- list
  ui.get(
    '/workspaces',
    kit.page('admin', async (c, page) => {
      const data = await readPage<ApiWorkspace>(
        kit,
        c,
        '/admin/v1/workspaces',
        { cursor: readCursor(c) },
        '/admin',
      );
      if (data instanceof Response) return data;
      return page.html(
        <Screen title="Workspaces" panel={page.panel} current={BASE} flash={page.flash}>
          <p>
            A workspace is what an agent connects to: a set of scopes, the tool groups served and the budgets.
            People get access through grants.
          </p>
          <p>
            <LinkButton href={`${BASE}/new`}>New workspace</LinkButton>
          </p>
          <DataTable<ApiWorkspace>
            caption="Workspaces"
            empty="No workspaces yet."
            rows={data.items}
            columns={[
              { header: 'Name', cell: (w) => <a href={wsHref(w.id)}>{w.name}</a> },
              { header: 'Mode', cell: (w) => w.mode },
              { header: 'Scopes', cell: (w) => listText(w.scopes, 'none') },
              { header: 'Groups', cell: (w) => w.groups.join(', ') },
              { header: 'Call budget', cell: (w) => String(w.callBudget) },
              { header: 'Daily quota', cell: (w) => (w.dailyQuota === null ? 'none' : String(w.dailyQuota)) },
              { header: 'State', cell: (w) => (w.disabled ? 'disabled' : 'enabled') },
            ]}
          />
          <Pager label="Workspaces pages" {...pagerLinks(BASE, data)} />
        </Screen>,
      );
    }),
  );

  // ---- create
  const newForm = (panel: PanelContext, values: Values, errors?: FormErrorSummary | null) => (
    <Screen title="New workspace" panel={panel} current={BASE} errors={errors}>
      <Form action={BASE} csrf={panel.csrfToken} label="New workspace">
        <TextField
          name="name"
          label="Name"
          required
          maxlength={32}
          value={values['name']}
          error={errors?.fields['name']}
          hint="Lowercase letters, digits, - or _, starting with a letter. It is part of the connection address: /mcp/<name>."
        />
        <RadioGroup
          name="mode"
          legend="Mode"
          value={values['mode']}
          options={[
            { value: 'stored', label: 'Stored: the scopes below, with keys kept on the server' },
            {
              value: 'pass-through',
              label: 'Pass-through: each person sends their own key; no stored scopes',
            },
          ]}
        />
        <GroupBoxes
          legend="Tool groups served"
          role={panel.viewer.role}
          selected={
            values['mode'] === undefined
              ? WORKSPACE_GROUPS.map((g) => g.value)
              : (values['groups'] ?? '').split(' ').filter(Boolean)
          }
        />
        <TextAreaField
          name="tools"
          label="Tool allow-list (optional)"
          rows={3}
          value={values['tools']}
          error={errors?.fields['tools']}
          spellcheck={false}
          hint="Tool names, one per line. Empty serves every tool of the groups."
        />
        <TextField
          name="callBudget"
          label="Call budget"
          type="number"
          min={1}
          inputmode="numeric"
          value={values['callBudget']}
          error={errors?.fields['callBudget']}
          hint="The most upstream requests one tool call may make. Empty uses the server default."
        />
        <TextField
          name="dailyQuota"
          label="Daily quota (optional)"
          type="number"
          min={1}
          inputmode="numeric"
          value={values['dailyQuota']}
          error={errors?.fields['dailyQuota']}
          hint="The most upstream requests the workspace may make per day (UTC). Empty means no limit."
        />
        <MemberScopesBox checked={values['memberScopes'] === '1'} />
        <TextAreaField
          name="scopes"
          label="Scopes"
          rows={3}
          value={values['scopes']}
          error={errors?.fields['scopes']}
          spellcheck={false}
          hint="Scope names, one per line. Stored workspaces only."
        />
        <TextField
          name="defaultScope"
          label="Default scope (optional)"
          maxlength={32}
          value={values['defaultScope']}
          error={errors?.fields['defaultScope']}
          hint="One of the scopes above, used when a call names none."
        />
        <Button>Create workspace</Button>
      </Form>
    </Screen>
  );

  ui.get(
    '/workspaces/new',
    kit.page('admin', (_c, page) => page.html(newForm(page.panel, {}))),
  );

  ui.post(
    '/workspaces',
    kit.form('admin', async (c, form) => {
      const values = {
        ...valuesOfForm(form),
        groups: checked(form, 'groups').join(' '),
        mode: field(form, 'mode') || 'stored',
        memberScopes: form.fields.has('memberScopes') ? '1' : '',
      };
      const tools = names(form, 'tools');
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/workspaces',
        {
          name: field(form, 'name'),
          mode: field(form, 'mode') === 'pass-through' ? 'pass-through' : 'stored',
          groups: checked(form, 'groups'),
          tools: tools.length === 0 ? null : tools,
          ...(numberOf(form, 'callBudget') === undefined ? {} : { callBudget: numberOf(form, 'callBudget') }),
          dailyQuota: numberOf(form, 'dailyQuota') ?? null,
          defaultScope: optional(form, 'defaultScope') ?? null,
          memberScopes: form.fields.has('memberScopes'),
          scopes: names(form, 'scopes'),
        },
        form,
      );
      if (result.status !== 201) {
        return rejected(kit, c, result, `${BASE}/new`, (errors) => newForm(form.panel, values, errors));
      }
      return kit.redirect(wsHref(bodyOf<ApiWorkspace>(result).id), 'created');
    }),
  );

  // ---- one workspace
  const detail = (
    panel: PanelContext,
    ws: ApiWorkspace,
    grants: { items: readonly ApiGrant[]; next: string | null; prev: string | null },
    users: readonly ApiUser[],
    extra: {
      flash?: Parameters<typeof Screen>[0]['flash'];
      errors?: FormErrorSummary | null;
      /** What was submitted to the form that was refused, to draw it again as typed. */
      submitted?: { readonly form: 'settings' | 'scopes' | 'grants'; readonly values: Values };
    },
  ) => {
    const here = wsHref(ws.id);
    const e = (n: string): string | undefined => extra.errors?.fields[n];
    // The value of a field of `form`: as submitted when that form was refused, else as stored.
    const typed = (form: 'settings' | 'scopes' | 'grants', n: string): string | undefined =>
      extra.submitted?.form === form ? (extra.submitted.values[n] ?? '') : undefined;
    return (
      <Screen
        title={`Workspace ${ws.name}`}
        panel={panel}
        current={BASE}
        flash={extra.flash}
        errors={extra.errors}
      >
        <Card id="facts" title="Overview">
          <Facts
            items={[
              ['Name', ws.name],
              ['Mode', ws.mode],
              ['State', ws.disabled ? 'disabled' : 'enabled'],
              ['Scopes', listText(ws.scopes, 'none')],
              ...(ws.mode === 'stored'
                ? [
                    ['Personal scopes', ws.memberScopes === true ? 'allowed' : 'not allowed'] as [
                      string,
                      string,
                    ],
                  ]
                : []),
              ...(ws.mode === 'stored' ? [['Writes', policyText(ws.writePolicy)] as [string, string]] : []),
              ['Connection address', <code>{`/mcp/${ws.name}`}</code>],
            ]}
          />
          {ws.disabled ? (
            <Form action={`${here}/enable`} csrf={panel.csrfToken} label="Enable the workspace">
              <Button variant="secondary">Enable workspace</Button>
            </Form>
          ) : (
            <ConfirmAction
              action={`${here}/disable`}
              csrf={panel.csrfToken}
              summary="Disable this workspace"
              confirm="Disable workspace"
            >
              <p>Nobody can use a disabled workspace until it is enabled again.</p>
            </ConfirmAction>
          )}
        </Card>
        <Card id="settings" title="Settings">
          <Form action={here} csrf={panel.csrfToken} label="Workspace settings">
            <GroupBoxes
              legend="Tool groups served"
              role={panel.viewer.role}
              selected={
                typed('settings', 'groups') === undefined
                  ? ws.groups
                  : (typed('settings', 'groups') ?? '').split(' ').filter(Boolean)
              }
            />
            <TextAreaField
              name="tools"
              label="Tool allow-list (optional)"
              rows={3}
              value={typed('settings', 'tools') ?? (ws.tools ?? []).join('\n')}
              error={e('tools')}
              spellcheck={false}
              hint="Tool names, one per line. Empty serves every tool of the groups."
            />
            <TextField
              name="callBudget"
              label="Call budget"
              type="number"
              min={1}
              inputmode="numeric"
              value={typed('settings', 'callBudget') ?? ws.callBudget}
              error={e('callBudget')}
              hint="The most upstream requests one tool call may make."
            />
            <TextField
              name="dailyQuota"
              label="Daily quota (optional)"
              type="number"
              min={1}
              inputmode="numeric"
              value={typed('settings', 'dailyQuota') ?? ws.dailyQuota ?? undefined}
              error={e('dailyQuota')}
              hint="Upstream requests per day (UTC). Empty means no limit."
            />
            {ws.mode === 'stored' ? (
              <TextField
                name="defaultScope"
                label="Default scope (optional)"
                maxlength={32}
                value={typed('settings', 'defaultScope') ?? ws.defaultScope ?? undefined}
                error={e('defaultScope')}
                hint="One of the scopes of this workspace."
              />
            ) : null}
            {ws.mode === 'stored' && panel.viewer.role === 'owner' ? (
              <SelectField
                name="writePolicy"
                label="Write policy"
                value={typed('settings', 'writePolicy') ?? ws.writePolicy ?? 'off'}
                options={WRITE_POLICIES}
                error={e('writePolicy')}
                hint="Whether assistants may propose changes to the store, and who approves each one before it is sent. It also needs the writes group and a scope that allows writes. Warning about the app's prompt: the server cannot tell a person from a client that answers by itself, so with it every access token and connected app of a person who can write is as good as write access."
              />
            ) : null}
            {ws.mode === 'stored' ? (
              <>
                <input type="hidden" name="memberScopesShown" value="1" />
                <MemberScopesBox
                  checked={
                    extra.submitted?.form === 'settings'
                      ? extra.submitted.values['memberScopes'] === '1'
                      : ws.memberScopes === true
                  }
                />
              </>
            ) : null}
            <Button>Save settings</Button>
          </Form>
        </Card>
        {ws.mode === 'stored' ? (
          <Card id="scopes" title="Scopes">
            <Form action={`${here}/scopes`} csrf={panel.csrfToken} label="Workspace scopes">
              <TextAreaField
                name="scopes"
                label="Scopes"
                rows={4}
                value={typed('scopes', 'scopes') ?? ws.scopes.join('\n')}
                error={e('scopes')}
                spellcheck={false}
                hint="Scope names, one per line. The default scope must stay in the list."
              />
              <Button>Save scopes</Button>
            </Form>
          </Card>
        ) : null}
        <Card id="grants" title="Who has access">
          <DataTable<ApiGrant>
            caption="Grants"
            empty="Nobody has access yet."
            rows={grants.items}
            columns={[
              {
                header: 'User',
                cell: (g) => (
                  <a href={`/admin/grants/${encodeURIComponent(g.id)}`}>{g.userName ?? g.userId}</a>
                ),
              },
              { header: 'Scopes', cell: (g) => listText(g.scopes) },
              { header: 'Groups', cell: (g) => listText(g.groups) },
              { header: 'Tools', cell: (g) => listText(g.tools) },
              { header: 'Budget', cell: (g) => (g.callBudget === null ? 'workspace' : String(g.callBudget)) },
              { header: 'Daily quota', cell: (g) => (g.dailyQuota === null ? 'none' : String(g.dailyQuota)) },
              {
                header: 'Remove',
                cell: (g) => (
                  <ConfirmAction
                    action={`/admin/grants/${encodeURIComponent(g.id)}/delete`}
                    csrf={panel.csrfToken}
                    summary="Remove"
                    confirm="Remove access"
                  >
                    <input type="hidden" name="workspace" value={ws.id} />
                    <p>They can no longer connect to this workspace.</p>
                  </ConfirmAction>
                ),
              },
            ]}
          />
          <Pager label="Grants pages" {...pagerLinks(here, grants, {}, 'gcursor')} />
          <h3>Give access</h3>
          <Form action={`${here}/grants`} csrf={panel.csrfToken} label="Give access">
            <SelectField
              name="userId"
              label="User"
              required
              value=""
              options={[
                { value: '', label: 'Choose a user' },
                ...users.map((u) => ({ value: u.id, label: `${u.name} (${u.role})` })),
              ]}
              hint={users.length >= 200 ? 'The first 200 users, by id.' : undefined}
            />
            <NarrowingFields
              workspace={ws}
              role={panel.viewer.role}
              values={extra.submitted?.form === 'grants' ? extra.submitted.values : {}}
              errors={extra.errors}
            />
            <Button>Give access</Button>
          </Form>
        </Card>
        <Card id="delete" title="Delete">
          <p>Deleting removes the workspace and every grant on it. Asks for a recent sign-in.</p>
          <ConfirmAction
            action={`${here}/delete`}
            csrf={panel.csrfToken}
            summary="Delete this workspace"
            confirm="Delete workspace"
          />
        </Card>
        <p>
          <a href={BASE}>Back to workspaces</a>
        </p>
      </Screen>
    );
  };

  ui.get(
    '/workspaces/:id',
    kit.page('admin', async (c, page) => {
      const ws = await readOne<ApiWorkspace>(
        kit,
        c,
        adminPath`/admin/v1/workspaces/${c.req.param('id') ?? ''}`,
        BASE,
      );
      if (ws instanceof Response) return ws;
      const grants = await readPage<ApiGrant>(
        kit,
        c,
        '/admin/v1/grants',
        { workspaceId: ws.id, cursor: readCursor(c, 'gcursor') },
        BASE,
      );
      if (grants instanceof Response) return grants;
      const users = await readPicker<ApiUser>(kit, c, '/admin/v1/users');
      return page.html(detail(page.panel, ws, grants, users, { flash: page.flash }));
    }),
  );

  const failDetail = async (
    c: Parameters<Parameters<typeof kit.page>[1]>[0],
    form: VerifiedForm,
    id: string,
    result: Parameters<typeof kit.fail>[1],
    which: 'settings' | 'scopes' | 'grants',
  ): Promise<Response> => {
    const back = wsHref(id);
    if (result.status !== 400 && result.status !== 409) return kit.fail(c, result, back);
    const ws = await readOne<ApiWorkspace>(kit, c, adminPath`/admin/v1/workspaces/${id}`, BASE);
    if (ws instanceof Response) return ws;
    const grants = await readPage<ApiGrant>(kit, c, '/admin/v1/grants', { workspaceId: id }, BASE);
    if (grants instanceof Response) return grants;
    const users = await readPicker<ApiUser>(kit, c, '/admin/v1/users');
    return rejected(kit, c, result, back, (errors) =>
      detail(form.panel, ws, grants, users, {
        errors,
        submitted: {
          form: which,
          values: {
            ...valuesOfForm(form),
            groups: checked(form, 'groups').join(' '),
            memberScopes: form.fields.has('memberScopes') ? '1' : '',
          },
        },
      }),
    );
  };
  ui.post(
    '/workspaces/:id',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const tools = names(form, 'tools');
      const body: Record<string, unknown> = {
        groups: checked(form, 'groups'),
        tools: tools.length === 0 ? null : tools,
        dailyQuota: numberOf(form, 'dailyQuota') ?? null,
        ...(numberOf(form, 'callBudget') === undefined ? {} : { callBudget: numberOf(form, 'callBudget') }),
        ...(form.fields.has('defaultScope') ? { defaultScope: optional(form, 'defaultScope') ?? null } : {}),
        // Only when the box was drawn (pass-through workspaces have none).
        ...(form.fields.has('memberScopesShown') ? { memberScopes: form.fields.has('memberScopes') } : {}),
        // Only an owner is shown the control; the API refuses it from anybody else.
        ...(form.fields.has('writePolicy') ? { writePolicy: field(form, 'writePolicy') } : {}),
      };
      const result = await kit.api(c, 'PATCH', adminPath`/admin/v1/workspaces/${id}`, body, form);
      if (result.status !== 200) return failDetail(c, form, id, result, 'settings');
      return kit.redirect(wsHref(id), 'saved');
    }),
  );

  ui.post(
    '/workspaces/:id/scopes',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const result = await kit.api(
        c,
        'PUT',
        adminPath`/admin/v1/workspaces/${id}/scopes`,
        { scopes: names(form, 'scopes') },
        form,
      );
      if (result.status !== 200) return failDetail(c, form, id, result, 'scopes');
      return kit.redirect(wsHref(id), 'saved');
    }),
  );

  for (const [action, disabled, flash] of [
    ['disable', true, 'disabled'],
    ['enable', false, 'enabled'],
  ] as const) {
    ui.post(
      `/workspaces/:id/${action}`,
      kit.form('admin', async (c, form) => {
        const id = c.req.param('id') ?? '';
        if (disabled && !confirmed(form)) return kit.redirect(wsHref(id));
        const result = await kit.api(c, 'PATCH', adminPath`/admin/v1/workspaces/${id}`, { disabled }, form);
        if (result.status !== 200) return kit.fail(c, result, wsHref(id));
        return kit.redirect(wsHref(id), flash);
      }),
    );
  }

  ui.post(
    '/workspaces/:id/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      if (!confirmed(form)) return kit.redirect(wsHref(id));
      const result = await kit.api(c, 'DELETE', adminPath`/admin/v1/workspaces/${id}`, undefined, form);
      if (result.status !== 204) return kit.fail(c, result, wsHref(id));
      return kit.redirect(BASE, 'deleted');
    }),
  );

  // ---- grants
  const narrowing = (form: VerifiedForm): Record<string, unknown> => {
    const scopes = names(form, 'scopes');
    const groups = checked(form, 'groups');
    const tools = names(form, 'tools');
    return {
      scopes: scopes.length === 0 ? null : scopes,
      groups: groups.length === 0 ? null : groups,
      tools: tools.length === 0 ? null : tools,
      callBudget: numberOf(form, 'callBudget') ?? null,
      dailyQuota: numberOf(form, 'dailyQuota') ?? null,
    };
  };

  ui.post(
    '/workspaces/:id/grants',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const userId = field(form, 'userId');
      if (userId === '') return kit.redirect(wsHref(id), 'invalid');
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/grants',
        { workspaceId: id, userId, ...narrowing(form) },
        form,
      );
      if (result.status !== 201) return failDetail(c, form, id, result, 'grants');
      // A grant with an owner-only group goes to its own page, which shows who the person really is (ADR-0021).
      const grant = result.body as ApiGrant;
      const privileged = grant.groups?.some((g) => g === 'writes' || g === 'admin') === true;
      return kit.redirect(
        privileged ? `/admin/grants/${encodeURIComponent(grant.id)}` : wsHref(id),
        'created',
      );
    }),
  );

  const grantScreen = (
    panel: PanelContext,
    grant: ApiGrant,
    ws: ApiWorkspace,
    flash: Parameters<typeof Screen>[0]['flash'],
    errors?: FormErrorSummary | null,
    /** Shown to an owner: an administrator may have set the email or linked a sign-in before this grant. */
    person?: { readonly email: string | null; readonly identities: readonly ApiIdentity[] } | null,
  ) => {
    const here = `/admin/grants/${encodeURIComponent(grant.id)}`;
    return (
      <Screen
        title={`Access of ${grant.userName ?? grant.userId}`}
        panel={panel}
        current={BASE}
        flash={flash}
        errors={errors}
      >
        <Card id="facts" title="Overview">
          <Facts
            items={[
              [
                'User',
                <a href={`/admin/users/${encodeURIComponent(grant.userId)}`}>
                  {grant.userName ?? grant.userId}
                </a>,
              ],
              ['Workspace', <a href={wsHref(ws.id)}>{ws.name}</a>],
            ]}
          />
        </Card>
        {person === undefined || person === null ? null : (
          <Card id="person" title="Check who this is">
            <p>
              Check that the email is theirs: an administrator may have set it earlier, and whoever signs in
              with it acts as this person. Giving somebody the writes or admin group for the first time signs
              them out, unlinks their sign-ins, disconnects their apps and ends the tokens that others issued.
              They sign in again with this email.
            </p>
            <Facts
              items={[
                ['Email', person.email ?? 'not set'],
                [
                  'Linked sign-ins',
                  listText(
                    person.identities.map((i) => i.provider),
                    'none',
                  ),
                ],
              ]}
            />
          </Card>
        )}
        <Card id="narrow" title="Narrowing">
          <p>A grant can only narrow what the workspace offers. Empty fields use the workspace.</p>
          <Form action={here} csrf={panel.csrfToken} label="Narrow the access">
            <NarrowingFields
              workspace={ws}
              role={panel.viewer.role}
              errors={errors}
              values={{
                scopes: (grant.scopes ?? []).join('\n'),
                groups: (grant.groups ?? []).join(' '),
                tools: (grant.tools ?? []).join('\n'),
                callBudget: grant.callBudget === null ? '' : String(grant.callBudget),
                dailyQuota: grant.dailyQuota === null ? '' : String(grant.dailyQuota),
              }}
            />
            <Button>Save</Button>
          </Form>
        </Card>
        <Card id="remove" title="Remove access">
          <ConfirmAction
            action={`${here}/delete`}
            csrf={panel.csrfToken}
            summary="Remove this access"
            confirm="Remove access"
          >
            <input type="hidden" name="workspace" value={ws.id} />
          </ConfirmAction>
        </Card>
        <p>
          <a href={wsHref(ws.id)}>Back to the workspace</a>
        </p>
      </Screen>
    );
  };

  ui.get(
    '/grants/:id',
    kit.page('admin', async (c, page) => {
      const grant = await readOne<ApiGrant>(
        kit,
        c,
        adminPath`/admin/v1/grants/${c.req.param('id') ?? ''}`,
        BASE,
      );
      if (grant instanceof Response) return grant;
      const ws = await readOne<ApiWorkspace>(
        kit,
        c,
        adminPath`/admin/v1/workspaces/${grant.workspaceId}`,
        BASE,
      );
      if (ws instanceof Response) return ws;
      const user = await readOne<ApiUser>(kit, c, adminPath`/admin/v1/users/${grant.userId}`, BASE);
      let person = null;
      if (
        page.panel.viewer.role === 'owner' &&
        !(user instanceof Response) &&
        ws.groups.some((g) => g === 'writes' || g === 'admin')
      ) {
        const identities = await kit.api(c, 'GET', adminPath`/admin/v1/users/${grant.userId}/identities`);
        if (identities.status === 200) {
          person = {
            email: user.email,
            identities: (identities.body as { items?: ApiIdentity[] }).items ?? [],
          };
        }
      }
      return page.html(
        grantScreen(
          page.panel,
          user instanceof Response ? grant : { ...grant, userName: user.name },
          ws,
          page.flash,
          null,
          person,
        ),
      );
    }),
  );

  ui.post(
    '/grants/:id',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const here = `/admin/grants/${encodeURIComponent(id)}`;
      const result = await kit.api(c, 'PATCH', adminPath`/admin/v1/grants/${id}`, narrowing(form), form);
      if (result.status !== 200) {
        const grant = await readOne<ApiGrant>(kit, c, adminPath`/admin/v1/grants/${id}`, BASE);
        if (grant instanceof Response) return grant;
        const ws = await readOne<ApiWorkspace>(
          kit,
          c,
          adminPath`/admin/v1/workspaces/${grant.workspaceId}`,
          BASE,
        );
        if (ws instanceof Response) return ws;
        return rejected(kit, c, result, here, (errors) => grantScreen(form.panel, grant, ws, null, errors));
      }
      return kit.redirect(here, 'saved');
    }),
  );

  ui.post(
    '/grants/:id/delete',
    kit.form('admin', async (c, form) => {
      const id = c.req.param('id') ?? '';
      const wanted = optional(form, 'workspace');
      const back = wanted === undefined ? BASE : wsHref(wanted);
      if (!confirmed(form)) return kit.redirect(back);
      const result = await kit.api(c, 'DELETE', adminPath`/admin/v1/grants/${id}`, undefined, form);
      if (result.status !== 204) return kit.fail(c, result, back);
      return kit.redirect(back, 'deleted');
    }),
  );
}

/** The narrowing fields of a grant (scopes, groups, tools, call budget), with what the workspace allows as help. */
function NarrowingFields(props: {
  readonly workspace: ApiWorkspace;
  readonly role: string;
  readonly values: Readonly<Record<string, string>>;
  readonly errors: FormErrorSummary | null | undefined;
}): JSX.Element {
  const e = (n: string): string | undefined => props.errors?.fields[n];
  const ws = props.workspace;
  return (
    <>
      {ws.mode === 'stored' ? (
        <TextAreaField
          name="scopes"
          label="Scopes (optional)"
          rows={3}
          value={props.values['scopes']}
          error={e('scopes')}
          spellcheck={false}
          hint={`Narrow to some of: ${listText(ws.scopes, 'none')}. One per line; empty uses all.`}
        />
      ) : null}
      <GroupBoxes
        legend={`Tool groups (none ticked: every group of the workspace except admin and writes, which are never implied: ${ws.groups.join(', ')})`}
        role={props.role}
        offered={ws.groups}
        selected={(props.values['groups'] ?? '').split(' ').filter(Boolean)}
      />
      <TextAreaField
        name="tools"
        label="Tools (optional)"
        rows={3}
        value={props.values['tools']}
        error={e('tools')}
        spellcheck={false}
        hint="Tool names, one per line, within the workspace's allow-list. Empty uses the workspace's."
      />
      <TextField
        name="callBudget"
        label="Call budget (optional)"
        type="number"
        min={1}
        max={ws.callBudget}
        inputmode="numeric"
        value={props.values['callBudget']}
        error={e('callBudget')}
        hint={`At most ${ws.callBudget}, the budget of the workspace. Empty uses it.`}
      />
      <TextField
        name="dailyQuota"
        label="Daily quota (optional)"
        type="number"
        min={1}
        inputmode="numeric"
        value={props.values['dailyQuota']}
        error={e('dailyQuota')}
        hint="Upstream requests per UTC day for this person here, next to the workspace's quota. Empty: no quota of their own."
      />
    </>
  );
}
