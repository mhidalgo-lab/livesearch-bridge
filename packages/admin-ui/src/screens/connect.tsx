// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin/connect` (every role): pick one of your workspaces, see its MCP URL and the configuration for each client.
// "Create token for this snippet" makes an `mcp` token for the signed-in person (admin API `POST /me/tokens`) and answers
// with the page itself, the snippets holding the token, once: never in a URL, a redirect or a flash. Every later visit
// shows a placeholder where the token goes.
import type { Context, Hono } from 'hono';
import type { JSX } from 'hono/jsx/jsx-runtime';
import {
  Button,
  Card,
  EmptyState,
  Facts,
  Form,
  Layout,
  LinkButton,
  QueryForm,
  SecretOnce,
  SelectField,
  TextField,
} from '../components.tsx';
import type { UiKit } from '../kit.ts';
import { htmlResponse } from '../pages.tsx';
import { type Snippet, snippetsFor, TOKEN_PLACEHOLDER } from '../snippets.ts';
import type { PanelContext } from '../types.ts';

const CONNECT = '/admin/connect';

interface Option {
  workspace: string;
  mode: 'stored' | 'pass-through';
  available: boolean;
}

/** A page of snippets with a copy button each. The code is text in a `<pre>`: JSX escapes it. */
function SnippetBlock(props: { readonly snippet: Snippet; readonly index: number }): JSX.Element {
  const { snippet, index } = props;
  const id = `snippet-${index}`;
  return (
    <section class="snippet" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>{snippet.label}</h3>
      <p>{snippet.where}</p>
      <pre>
        <code id={id}>{snippet.code}</code>
      </pre>
      <button type="button" class="button button-secondary" data-copy={id} hidden>
        Copy
      </button>
      {snippet.notes.length === 0 ? null : (
        <ul class="notes-list">
          {snippet.notes.map((n) => (
            <li>{n}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

const today = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function registerConnect(ui: Hono, kit: UiKit): void {
  const mcpUrl = (workspace: string): string =>
    new URL(`/mcp/${encodeURIComponent(workspace)}`, kit.deps.publicUrl).href;

  async function options(c: Context): Promise<Option[] | null> {
    const result = await kit.api(c, 'GET', '/admin/v1/me/grants');
    const items = (result.body as { items?: unknown } | null)?.items;
    if (result.status !== 200 || !Array.isArray(items)) return null;
    return (items as Option[]).filter((o) => o.available);
  }

  function pageFor(
    panel: PanelContext,
    all: Option[],
    selected: Option | undefined,
    flash: Parameters<typeof Layout>[0]['flash'],
    token?: string,
  ): JSX.Element {
    return (
      <Layout title="Connect" panel={panel} current={CONNECT} flash={flash ?? null}>
        {all.length === 0 ? (
          <EmptyState message="You have no workspace to connect to yet. Ask an administrator for access." />
        ) : (
          <>
            <Card id="pick" title="Workspace">
              <QueryForm action={CONNECT} label="Pick a workspace">
                <SelectField
                  name="workspace"
                  label="Workspace"
                  value={selected?.workspace}
                  options={all.map((o) => ({ value: o.workspace, label: o.workspace }))}
                />
                <Button variant="secondary">Show</Button>
              </QueryForm>
            </Card>
            {selected === undefined ? null : (
              <>
                <Card id="url" title="MCP address">
                  <Facts
                    items={[
                      ['Workspace', <code>{selected.workspace}</code>],
                      ['URL', <code id="mcp-url">{mcpUrl(selected.workspace)}</code>],
                    ]}
                  />
                  <p class="muted">
                    Your tool sends your device token in the <code>Authorization</code> header. The token
                    gives your tools exactly the access listed under <a href="/admin/me">My access</a>.
                  </p>
                </Card>
                <Card id="token" title="Token">
                  {token === undefined ? (
                    <>
                      <p>
                        The snippets below show <code>{TOKEN_PLACEHOLDER}</code> where the token goes. Create
                        a token and the snippets are shown again with it filled in, once.
                      </p>
                      <Form
                        action={`${CONNECT}/token`}
                        csrf={panel.csrfToken}
                        label="Create a token for this snippet"
                      >
                        <input type="hidden" name="workspace" value={selected.workspace} />
                        <TextField
                          name="days"
                          label="Days it stays valid"
                          type="number"
                          min={1}
                          max={365}
                          value={90}
                          inputmode="numeric"
                        />
                        <Button>Create token for this snippet</Button>
                      </Form>
                      <p class="muted">
                        Needs a recent sign-in. You can also use a token you already have: put it in place of
                        the placeholder.
                      </p>
                    </>
                  ) : (
                    <>
                      <p>
                        <strong>This is the only time the token is shown.</strong> Copy the snippet for your
                        tool now; if you lose it, revoke the token under <a href="/admin/me">My access</a> and
                        create another.
                      </p>
                      <SecretOnce id="device-token" label="Device token" value={token} />
                    </>
                  )}
                </Card>
                {snippetsFor({
                  url: mcpUrl(selected.workspace),
                  workspace: selected.workspace,
                  token,
                  passThrough: selected.mode === 'pass-through',
                }).map((snippet, i) => (
                  <SnippetBlock snippet={snippet} index={i} />
                ))}
              </>
            )}
          </>
        )}
        <p>
          <LinkButton href="/admin/me" variant="secondary">
            My access
          </LinkButton>
        </p>
      </Layout>
    );
  }

  ui.get(
    '/connect',
    kit.page('member', async (c, page) => {
      const all = await options(c);
      if (all === null) return kit.redirect('/admin', 'unavailable');
      const asked = c.req.query('workspace');
      const selected = all.find((o) => o.workspace === asked) ?? all[0];
      return page.html(pageFor(page.panel, all, selected, page.flash));
    }),
  );

  ui.post(
    '/connect/token',
    kit.form('member', async (c, form) => {
      const all = await options(c);
      const selected = all?.find((o) => o.workspace === form.fields.get('workspace'));
      const back = `${CONNECT}${selected === undefined ? '' : `?workspace=${encodeURIComponent(selected.workspace)}`}`;
      if (all === null || selected === undefined) return kit.redirect(CONNECT, 'not_found');
      const days = Number.parseInt(form.fields.get('days') ?? '', 10);
      const result = await kit.api(
        c,
        'POST',
        '/admin/v1/me/tokens',
        {
          name: `Connect ${selected.workspace} ${today(kit.deps.now())}`,
          ...(Number.isInteger(days) ? { expiresInDays: days } : {}),
        },
        form,
      );
      const token = (result.body as { token?: unknown } | null)?.token;
      if (result.status !== 201 || typeof token !== 'string') return kit.fail(c, result, back);
      // Rendered in this response only (no-store): the token is in no URL, redirect or cookie.
      return htmlResponse(pageFor(form.panel, all, selected, null, token));
    }),
  );
}
