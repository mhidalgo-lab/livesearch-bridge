// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// The `/auth/*` pages the host serves to people who are not (or no longer) signed in: sign-in, owner setup,
// re-authentication and the error page. Complete HTML documents as strings; the host adds `authPageHeaders(kind)`.
// Secrets never travel in a URL here: the setup code and an admin token are typed into password fields and posted in the
// request body, and the pages never put a submitted value back into a field.
import type { JSX } from 'hono/jsx/jsx-runtime';
import { Layout, localHref, RadioGroup } from './components.tsx';
import { errorText, renderDocument } from './pages.tsx';
import type { AuthPageRenderer, AuthProviderLink, ConsentPageInput } from './types.ts';

/** Where a sign-in sends the person when `next` is missing or is not a local path. */
export const DEFAULT_NEXT = '/admin';

/** The OAuth authorization endpoint (ADR-0019): its query may be up to 2 048 characters long. */
const OAUTH_AUTHORIZE = '/oauth/authorize';

/** A same-origin path to return to after sign-in, or the panel's start page. Never an absolute URL. */
export function safeNext(next: string | undefined): string {
  if (next === undefined) return DEFAULT_NEXT;
  const oauth = next === OAUTH_AUTHORIZE || next.startsWith(`${OAUTH_AUTHORIZE}?`);
  if (next.length > (oauth ? 2048 : 512)) return DEFAULT_NEXT;
  try {
    return localHref(next);
  } catch {
    return DEFAULT_NEXT;
  }
}

const NOTICES: Readonly<Record<string, { kind: 'success' | 'info' | 'error'; text: string }>> = {
  signed_out: { kind: 'success', text: 'You are signed out.' },
  expired: { kind: 'info', text: 'Your session ended. Sign in again to continue.' },
  denied: { kind: 'error', text: 'That sign-in was not allowed. Ask an owner to add you.' },
  failed: { kind: 'error', text: 'The sign-in did not work. Try again.' },
  throttled: { kind: 'error', text: 'Too many attempts. Wait a minute and try again.' },
};

function RequestId(props: { readonly id: string }): JSX.Element {
  return (
    <p class="muted">
      <small>
        Request id: <code>{props.id}</code>
      </small>
    </p>
  );
}

function Notice(props: { readonly notice: string | undefined }): JSX.Element | null {
  const n = props.notice === undefined ? undefined : NOTICES[props.notice];
  if (n === undefined) return null;
  return (
    <div class={`flash flash-${n.kind}`} role={n.kind === 'error' ? 'alert' : 'status'}>
      {n.text}
    </div>
  );
}

/** A password-type field for a secret the person pastes: never pre-filled, never autofilled, never spell-checked. */
function SecretField(props: {
  readonly name: string;
  readonly label: string;
  readonly hint: string;
  readonly maxlength: number;
}): JSX.Element {
  return (
    <div class="field">
      <label for={props.name}>{props.label}</label>
      <p class="hint" id={`${props.name}-hint`}>
        {props.hint}
      </p>
      <input
        id={props.name}
        name={props.name}
        type="password"
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        required
        maxlength={props.maxlength}
        aria-describedby={`${props.name}-hint`}
      />
    </div>
  );
}

const TOKEN_MAX = 512;
const CODE_MAX = 128;

const redirectProviders = (providers: readonly AuthProviderLink[]): AuthProviderLink[] =>
  providers.filter((p) => p.kind === 'redirect');

function SignInPage(p: Parameters<AuthPageRenderer['signIn']>[0]): JSX.Element {
  const next = safeNext(p.next);
  const header = p.providers.filter((x) => x.kind === 'header');
  const links = [...redirectProviders(p.providers)];
  const none = links.length === 0 && header.length === 0 && !p.tokenSignIn;
  return (
    <Layout title="Sign in">
      <Notice notice={p.notice} />
      {none ? <p>No sign-in method is configured on this server.</p> : null}
      {links.length > 0 || header.length > 0 ? (
        <ul class="providers" aria-label="Sign-in providers">
          {links.map((x) => (
            <li>
              <a
                class="button"
                href={`/auth/login/${encodeURIComponent(x.id)}?next=${encodeURIComponent(next)}`}
              >
                {`Continue with ${x.label}`}
              </a>
            </li>
          ))}
          {header.map((x) => (
            <li>
              <a class="button" href={`/auth/cf-access?next=${encodeURIComponent(next)}`}>
                {`Continue with ${x.label}`}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {p.tokenSignIn ? (
        <section class="card" aria-labelledby="token-heading">
          <h2 id="token-heading">Sign in with an admin token</h2>
          <form
            method="post"
            action="/auth/token"
            autocomplete="off"
            aria-label="Sign in with an admin token"
          >
            <input type="hidden" name="next" value={next} />
            <input type="hidden" name="_csrf" value={p.formToken} />
            <SecretField
              name="token"
              label="Admin token"
              hint="An admin-scope device token of an owner or admin."
              maxlength={TOKEN_MAX}
            />
            <button type="submit" class="button">
              Sign in
            </button>
          </form>
        </section>
      ) : null}
      <RequestId id={p.requestId} />
    </Layout>
  );
}

function SetupPage(p: Parameters<AuthPageRenderer['setup']>[0]): JSX.Element {
  return (
    <Layout title="Set up the first owner">
      {p.error === 'invalid_code' ? (
        <div class="flash flash-error" role="alert">
          That setup code is not valid, was used, or has expired. Make a new one.
        </div>
      ) : null}
      {p.error === 'failed' ? (
        <div class="flash flash-error" role="alert">
          The setup did not work. Try again.
        </div>
      ) : null}
      <p>
        Sign in as the owner with the single-use setup code made by{' '}
        <code>livesearch-bridge admin setup-code</code>.
      </p>
      <form method="post" action="/auth/setup" autocomplete="off" aria-label="Owner setup">
        <input type="hidden" name="_csrf" value={p.formToken} />
        <SecretField
          name="code"
          label="Setup code"
          hint="It is sent in the request body only, never in the address."
          maxlength={CODE_MAX}
        />
        {p.providers.length === 0 ? (
          <p>No sign-in provider is configured.</p>
        ) : (
          <>
            <RadioGroup
              name="provider"
              legend="Sign in with"
              options={p.providers.map((x) => ({ value: x.id, label: x.label }))}
            />
            <button type="submit" class="button">
              Continue
            </button>
          </>
        )}
      </form>
      <RequestId id={p.requestId} />
    </Layout>
  );
}

function ReauthPage(p: Parameters<AuthPageRenderer['reauth']>[0]): JSX.Element {
  const next = safeNext(p.next);
  return (
    <Layout title="Sign in again">
      <p>
        This change needs a recent sign-in. Nothing was changed. Sign in again with the same account to
        continue.
      </p>
      <form method="post" action="/auth/reauth" autocomplete="off" aria-label="Sign in again">
        <input type="hidden" name="next" value={next} />
        <input type="hidden" name="_csrf" value={p.formToken} />
        <input type="hidden" name="provider" value={p.provider.id} />
        {p.tokenSignIn || p.provider.kind === 'token' ? (
          <SecretField
            name="token"
            label="Admin token"
            hint="Paste an admin-scope device token of your own account."
            maxlength={TOKEN_MAX}
          />
        ) : null}
        <button type="submit" class="button">
          {p.provider.kind === 'token' ? 'Sign in again' : `Continue with ${p.provider.label}`}
        </button>
      </form>
      <RequestId id={p.requestId} />
    </Layout>
  );
}

function ErrorPage(p: Parameters<AuthPageRenderer['error']>[0]): JSX.Element {
  const fixed = errorText(p.status);
  return (
    <Layout title={p.title === '' ? fixed.title : p.title}>
      <p>{fixed.text}</p>
      <p>
        <a href="/auth/login">Go to sign-in</a>
      </p>
      <RequestId id={p.requestId} />
    </Layout>
  );
}

/** The same sentences as the built-in consent page of the server. */
const CONSENT_WRITES_TEXT: Readonly<Record<ConsentPageInput['writes'], string>> = {
  none: 'It cannot change anything on this server.',
  propose: 'It can propose changes to the store. Nothing is sent until the change is approved.',
  approve:
    'It can propose changes to the store and can approve them itself: the server cannot tell your answer from the answer of an app. Allow only an app you would trust to change the store as you.',
};

function ConsentPage(p: ConsentPageInput): JSX.Element {
  const name = p.clientName ?? 'An application';
  const hidden = (
    <>
      <input type="hidden" name="_csrf" value={p.csrfToken} />
      {p.fields.map(([k, v]) => (
        <input type="hidden" name={k} value={v} />
      ))}
    </>
  );
  return (
    <Layout title="Connect an application">
      {p.clientKind === 'dcr' ? (
        <>
          <div class="flash flash-error" role="alert">
            <strong>{`Unverified app, registered here ${p.registeredAgo ?? ''}.`}</strong> This server cannot
            confirm who made it. Its name below is its own claim.
          </div>
          <p>
            An application that calls itself <strong>{name}</strong> wants to use the workspace{' '}
            <strong>{p.workspace}</strong> as you.
          </p>
        </>
      ) : (
        <p>
          <strong>{name}</strong> (published by <code>{p.clientOrigin}</code>) wants to use the workspace{' '}
          <strong>{p.workspace}</strong> as you.
        </p>
      )}
      <p>
        After you answer, your browser goes to{' '}
        <strong>
          <code>{p.redirectHost}</code>
        </strong>
        . Allow only if you expect that.
      </p>
      <section class="card" aria-labelledby="consent-tools">
        <h2 id="consent-tools">It will be able to call these tools</h2>
        {p.tools.length === 0 ? (
          <p class="muted">No tools.</p>
        ) : (
          <ul>
            {p.tools.map((t) => (
              <li>
                <code>{t}</code>
              </li>
            ))}
          </ul>
        )}
        <p class="muted">
          {CONSENT_WRITES_TEXT[p.writes]} You can disconnect it at any time in{' '}
          <a href={localHref(p.connectionsHref)}>Connected apps</a>.
        </p>
      </section>
      {p.replaces ? (
        <div class="flash flash-info" role="status">
          This replaces the connection this application already has to this workspace.
        </div>
      ) : null}
      {p.atCap ? (
        <>
          <div class="flash flash-error" role="alert">
            {`You already have ${p.maxConnections} connected apps. Disconnect one in Connected apps, then try again.`}
          </div>
          <form method="post" action="/oauth/authorize" aria-label="Cancel the connection">
            {hidden}
            <button type="submit" class="button button-secondary" name="decision" value="deny">
              Cancel
            </button>
          </form>
        </>
      ) : (
        <form method="post" action="/oauth/authorize" aria-label="Allow or deny the connection">
          {hidden}
          <button type="submit" class="button" name="decision" value="allow">
            Allow
          </button>{' '}
          <button type="submit" class="button button-secondary" name="decision" value="deny">
            Deny
          </button>
        </form>
      )}
      <RequestId id={p.requestId} />
    </Layout>
  );
}

/** The pages of `/auth/*` and the OAuth consent page. */
export const authPages: AuthPageRenderer = {
  consent: (p) => renderDocument(<ConsentPage {...p} />),
  signIn: (p) => renderDocument(<SignInPage {...p} />),
  setup: (p) => renderDocument(<SetupPage {...p} />),
  reauth: (p) => renderDocument(<ReauthPage {...p} />),
  error: (p) => renderDocument(<ErrorPage {...p} />),
};
