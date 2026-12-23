// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// Admin panel components. Server-rendered Hono JSX: every string goes through Hono's auto-escaping. Never use `raw()`,
// the `html` helper or `dangerouslySetInnerHTML` here (scripts/check-ui-escaping.ts fails the lint).
// Accessibility: landmarks, a skip link, labelled controls, errors tied to their field, captions on tables, focus
// styles and 44 px targets in the stylesheet. Nothing needs JavaScript.
import type { Child } from 'hono/jsx';
import type { JSX } from 'hono/jsx/jsx-runtime';
import { ASSETS, assetHref } from './assets.ts';
import type { FlashMessage } from './flash.ts';
import type { PanelContext, PanelRole } from './types.ts';

/** Roles, lowest first. */
export type UiRole = PanelRole;
export const UI_ROLE_RANK: Readonly<Record<UiRole, number>> = Object.freeze({
  member: 1,
  admin: 2,
  owner: 3,
});

/** Form field carrying the CSRF token (the host checks it on every unsafe request). */
export const CSRF_FIELD = '_csrf';

/** One entry of the main navigation. Screens add theirs here. */
export interface NavItem {
  readonly href: string;
  readonly label: string;
  /** Least role that sees the entry (the route checks again). */
  readonly minRole: UiRole;
  /** Shown only while this feature is on (`oauth`: OAuth for MCP clients, ADR-0019). */
  readonly feature?: 'oauth';
}

/** Features of the server that add navigation entries. */
export interface NavFeatures {
  readonly oauth?: boolean | undefined;
}

/** Owners and admins manage the server; everyone sees their own access, the connect page and their account. */
export const NAV_ITEMS: readonly NavItem[] = Object.freeze([
  { href: '/admin', label: 'Overview', minRole: 'admin' },
  { href: '/admin/credentials', label: 'Credentials', minRole: 'admin' },
  { href: '/admin/scopes', label: 'Scopes', minRole: 'admin' },
  { href: '/admin/workspaces', label: 'Workspaces', minRole: 'admin' },
  { href: '/admin/monitors', label: 'Monitors', minRole: 'admin' },
  { href: '/admin/users', label: 'Users', minRole: 'admin' },
  { href: '/admin/tokens', label: 'Tokens', minRole: 'admin' },
  { href: '/admin/audit', label: 'Audit', minRole: 'admin' },
  { href: '/admin/usage', label: 'Usage', minRole: 'admin' },
  { href: '/admin/oauth', label: 'OAuth', minRole: 'admin', feature: 'oauth' },
  { href: '/admin/changes', label: 'Changes', minRole: 'member' },
  { href: '/admin/me', label: 'My access', minRole: 'member' },
  { href: '/admin/connect', label: 'Connect', minRole: 'member' },
  { href: '/admin/connections', label: 'Connected apps', minRole: 'member', feature: 'oauth' },
  { href: '/admin/account', label: 'Account', minRole: 'member' },
]);

/** The navigation entries a role sees. */
export const navFor = (role: UiRole, features: NavFeatures = {}): readonly NavItem[] =>
  NAV_ITEMS.filter(
    (item) =>
      UI_ROLE_RANK[role] >= UI_ROLE_RANK[item.minRole] &&
      (item.feature === undefined || features[item.feature] === true),
  );

/**
 * Same-origin path for `href` / `action`: starts with one `/`, no backslash, printable ASCII. Anything else throws, so
 * a component can never emit `javascript:` or another origin, whatever a caller passes.
 */
export function localHref(path: string): string {
  if (!/^\/(?![/\\])[!-~]*$/.test(path) || path.includes('\\')) {
    throw new TypeError('admin UI links must be same-origin paths');
  }
  return path;
}

/** The product name shown in the header and the title. */
export const PRODUCT_NAME = 'LiveSearch Bridge';

// ---------------------------------------------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------------------------------------------

export interface DocumentProps {
  readonly title: string;
  readonly children?: Child;
}

/** `<html>` with the stylesheet and the optional script (both same-origin, with SRI). */
export function Document(props: DocumentProps): JSX.Element {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="referrer" content="same-origin" />
        <meta name="color-scheme" content="light dark" />
        <title>{`${props.title} · ${PRODUCT_NAME}`}</title>
        <link rel="stylesheet" href={assetHref(ASSETS.css)} integrity={ASSETS.css.integrity} />
        <script src={assetHref(ASSETS.js)} integrity={ASSETS.js.integrity} defer></script>
      </head>
      <body>{props.children}</body>
    </html>
  );
}

export interface LayoutProps {
  readonly title: string;
  /** Signed-in context; omitted on sign-in and error pages shown to anyone. */
  readonly panel?: PanelContext | undefined;
  /** `href` of the current page (marked in the nav). */
  readonly current?: string | undefined;
  readonly flash?: FlashMessage | null | undefined;
  readonly children?: Child;
}

/** The page frame: skip link, header with nav, main landmark (with the flash), footer with the signed-in person. */
export function Layout(props: LayoutProps): JSX.Element {
  const panel = props.panel;
  return (
    <Document title={props.title}>
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <header class="site-header">
        <div class="bar">
          <a class="brand" href={panel ? '/admin' : '/auth/login'}>
            {PRODUCT_NAME}
          </a>
          {panel ? (
            <Nav role={panel.viewer.role} current={props.current} features={{ oauth: panel.oauth }} />
          ) : null}
        </div>
      </header>
      <main id="main" tabindex={-1}>
        {props.flash ? <Flash message={props.flash} /> : null}
        <h1>{props.title}</h1>
        {props.children}
      </main>
      <footer class="site-footer">
        <div class="bar">
          {panel ? (
            <>
              <span>
                Signed in as <strong>{panel.viewer.name}</strong> ({panel.viewer.role})
              </span>
              <SignOut csrf={panel.csrfToken} />
            </>
          ) : (
            <span>{PRODUCT_NAME} admin</span>
          )}
        </div>
      </footer>
    </Document>
  );
}

/** The main navigation for `role`. */
export function Nav(props: {
  readonly role: UiRole;
  readonly current?: string | undefined;
  readonly features?: NavFeatures | undefined;
}): JSX.Element {
  return (
    <nav class="nav" aria-label="Main">
      <ul>
        {navFor(props.role, props.features).map((item) => (
          <li>
            <a href={localHref(item.href)} aria-current={item.href === props.current ? 'page' : undefined}>
              {item.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function Flash(props: { readonly message: FlashMessage }): JSX.Element {
  const { kind, text } = props.message;
  return (
    <div class={`flash flash-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {text}
    </div>
  );
}

/** Sign out of this browser (`POST /auth/logout`), or of every browser with `everywhere` (the field `everywhere=1`). */
export function SignOut(props: { readonly csrf: string; readonly everywhere?: boolean }): JSX.Element {
  return (
    <Form
      action="/auth/logout"
      csrf={props.csrf}
      label={props.everywhere ? 'Sign out everywhere' : 'Sign out'}
    >
      {props.everywhere ? <input type="hidden" name="everywhere" value="1" /> : null}
      <button type="submit" class="button button-secondary">
        {props.everywhere ? 'Sign out everywhere' : 'Sign out'}
      </button>
    </Form>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------------------------------------------

export interface FormProps {
  /** Same-origin path. */
  readonly action: string;
  /** The session's CSRF token: every form carries it (the host checks it). */
  readonly csrf: string;
  readonly label?: string | undefined;
  /** Question the optional script asks before the form is sent (`data-confirm`); the server never relies on it. */
  readonly confirm?: string | undefined;
  readonly children?: Child;
}

/** A POST form (urlencoded) with the CSRF hidden field. The only way screens should build forms. */
export function Form(props: FormProps): JSX.Element {
  return (
    <form
      method="post"
      action={localHref(props.action)}
      aria-label={props.label}
      data-confirm={props.confirm}
    >
      <input type="hidden" name={CSRF_FIELD} value={props.csrf} />
      {props.children}
    </form>
  );
}

export interface FieldProps {
  /** The control's `name`, and its `id` unless `id` is given. */
  readonly name: string;
  /** Unique on the page; defaults to `name`. Set it when two forms on one page share a field name. */
  readonly id?: string;
  readonly label: string;
  readonly hint?: string | undefined;
  /** Validation message for this field (shown above the control, announced with it). */
  readonly error?: string | undefined;
  readonly type?: 'text' | 'email' | 'number' | 'url' | 'password';
  readonly value?: string | number | undefined;
  readonly required?: boolean;
  readonly autocomplete?: string;
  readonly inputmode?: 'text' | 'numeric' | 'email' | 'url';
  readonly maxlength?: number;
  readonly min?: number;
  readonly max?: number;
  /** Off for secrets and identifiers (no spelling suggestions sent anywhere). */
  readonly spellcheck?: boolean;
}

const describedBy = (name: string, hint: unknown, error: unknown): string | undefined => {
  const ids = [hint ? `${name}-hint` : null, error ? `${name}-error` : null].filter((x) => x !== null);
  return ids.length > 0 ? ids.join(' ') : undefined;
};

export function TextField(props: FieldProps): JSX.Element {
  const id = props.id ?? props.name;
  return (
    <div class="field">
      <label for={id}>{props.label}</label>
      {props.hint ? (
        <p class="hint" id={`${id}-hint`}>
          {props.hint}
        </p>
      ) : null}
      {props.error ? (
        <p class="error" id={`${id}-error`}>
          {props.error}
        </p>
      ) : null}
      <input
        id={id}
        name={props.name}
        type={props.type ?? 'text'}
        // A password field is never given a value, whatever the caller passes: a secret is never put back in a page.
        value={props.value === undefined || props.type === 'password' ? undefined : String(props.value)}
        required={props.required}
        autocomplete={props.type === 'password' ? 'off' : props.autocomplete}
        inputmode={props.inputmode}
        maxlength={props.maxlength}
        min={props.min}
        max={props.max}
        spellcheck={props.type === 'password' ? false : props.spellcheck}
        autocapitalize={props.type === 'password' ? 'off' : undefined}
        aria-invalid={props.error ? 'true' : undefined}
        aria-describedby={describedBy(id, props.hint, props.error)}
      />
    </div>
  );
}

export interface TextAreaFieldProps extends Omit<FieldProps, 'type' | 'inputmode' | 'min' | 'max' | 'value'> {
  readonly value?: string | undefined;
  readonly rows?: number;
}

/** A multi-line text field (a few short lines, e.g. `Type=PREFIX` pairs). */
export function TextAreaField(props: TextAreaFieldProps): JSX.Element {
  return (
    <div class="field">
      <label for={props.name}>{props.label}</label>
      {props.hint ? (
        <p class="hint" id={`${props.name}-hint`}>
          {props.hint}
        </p>
      ) : null}
      {props.error ? (
        <p class="error" id={`${props.name}-error`}>
          {props.error}
        </p>
      ) : null}
      <textarea
        id={props.name}
        name={props.name}
        rows={props.rows ?? 4}
        required={props.required}
        autocomplete={props.autocomplete}
        maxlength={props.maxlength}
        spellcheck={props.spellcheck}
        aria-invalid={props.error ? 'true' : undefined}
        aria-describedby={describedBy(props.name, props.hint, props.error)}
      >
        {props.value ?? ''}
      </textarea>
    </div>
  );
}

export interface SelectFieldProps
  extends Omit<
    FieldProps,
    'type' | 'autocomplete' | 'inputmode' | 'maxlength' | 'min' | 'max' | 'spellcheck'
  > {
  readonly options: readonly { readonly value: string; readonly label: string }[];
}

export function SelectField(props: SelectFieldProps): JSX.Element {
  return (
    <div class="field">
      <label for={props.name}>{props.label}</label>
      {props.hint ? (
        <p class="hint" id={`${props.name}-hint`}>
          {props.hint}
        </p>
      ) : null}
      {props.error ? (
        <p class="error" id={`${props.name}-error`}>
          {props.error}
        </p>
      ) : null}
      <select
        id={props.name}
        name={props.name}
        required={props.required}
        aria-invalid={props.error ? 'true' : undefined}
        aria-describedby={describedBy(props.name, props.hint, props.error)}
      >
        {props.options.map((o) => (
          <option value={o.value} selected={String(props.value) === o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export interface CheckboxProps {
  readonly name: string;
  /** Distinguishes several boxes with one `name`. */
  readonly id?: string;
  /** Text, or text with a badge. */
  readonly label: Child;
  readonly value?: string;
  readonly checked?: boolean;
  /** Hint under the label, tied with `aria-describedby`. */
  readonly hint?: string;
}

export function Checkbox(props: CheckboxProps): JSX.Element {
  const id = props.id ?? props.name;
  return (
    <div class="check">
      <input
        type="checkbox"
        id={id}
        name={props.name}
        value={props.value ?? '1'}
        checked={props.checked}
        aria-describedby={props.hint ? `${id}-hint` : undefined}
      />
      <label for={id}>{props.label}</label>
      {props.hint ? (
        <span class="hint" id={`${id}-hint`}>
          {props.hint}
        </span>
      ) : null}
    </div>
  );
}

export function Button(props: {
  readonly children?: Child;
  readonly variant?: 'primary' | 'secondary' | 'danger';
  readonly type?: 'submit' | 'button';
  /** Name and value this button posts (a secondary action of the same form, handled before saving). */
  readonly name?: string;
  readonly value?: string;
  /** Skip the browser's required-field checks: the button saves nothing. */
  readonly formnovalidate?: boolean;
}): JSX.Element {
  const variant = props.variant ?? 'primary';
  return (
    <button
      type={props.type ?? 'submit'}
      {...(props.name === undefined ? {} : { name: props.name })}
      {...(props.value === undefined ? {} : { value: props.value })}
      {...(props.formnovalidate === true ? { formnovalidate: true } : {})}
      class={variant === 'primary' ? 'button' : `button button-${variant}`}
    >
      {props.children}
    </button>
  );
}

/** Field a destructive form must carry (`confirm=yes`); the handler checks it and asks again without it. */
export const CONFIRM_FIELD = 'confirm';

/**
 * A destructive action behind a disclosure: the first activation only reveals the explanation and the real button.
 * Works without JavaScript and with the keyboard (`<details>`/`<summary>`). The form carries `confirm=yes`.
 */
export function ConfirmAction(props: {
  readonly action: string;
  readonly csrf: string;
  readonly summary: string;
  /** Text of the real button, and of the question the optional script asks. */
  readonly confirm: string;
  readonly children?: Child;
}): JSX.Element {
  return (
    <details class="confirm">
      <summary>{props.summary}</summary>
      <Form action={props.action} csrf={props.csrf} confirm={`${props.confirm}?`}>
        <input type="hidden" name={CONFIRM_FIELD} value="yes" />
        {props.children}
        <Button variant="danger">{props.confirm}</Button>
      </Form>
    </details>
  );
}

/**
 * A GET form (filters, pickers): no CSRF token, because it changes nothing. Its fields end up in the URL, so never
 * put a secret in one.
 */
export function QueryForm(props: {
  readonly action: string;
  readonly label: string;
  readonly children?: Child;
}): JSX.Element {
  return (
    <form method="get" action={localHref(props.action)} aria-label={props.label} class="query-form">
      {props.children}
    </form>
  );
}

/**
 * Text shown once (a new device token): selectable, with a copy button the optional script reveals when the clipboard API
 * is there.
 */
export function SecretOnce(props: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}): JSX.Element {
  return (
    <div class="field">
      <p>
        <strong id={`${props.id}-label`}>{props.label}</strong>
      </p>
      <p>
        <code id={props.id}>{props.value}</code>
      </p>
      <button type="button" class="button button-secondary" data-copy={props.id} hidden>
        Copy
      </button>
    </div>
  );
}

/**
 * Previous and next links of a keyset-paged list (`href`s are same-origin paths built with `cursorHref`, or null at the
 * ends). Renders nothing when both are null.
 */
export function Pager(props: {
  readonly label: string;
  readonly prev: string | null;
  readonly next: string | null;
}): JSX.Element | null {
  if (props.prev === null && props.next === null) return null;
  return (
    <nav class="pager" aria-label={props.label}>
      {props.prev === null ? null : (
        <a class="button button-secondary" href={localHref(props.prev)} rel="prev">
          Previous
        </a>
      )}
      {props.next === null ? null : (
        <a class="button button-secondary" href={localHref(props.next)} rel="next">
          Next
        </a>
      )}
    </nav>
  );
}

export type BadgeTone = 'ok' | 'info' | 'error' | 'muted';

/** A short status word (`valid`, `revoked`, `read`); colour is never the only signal (the word is the content). */
export function Badge(props: { readonly tone: BadgeTone; readonly children?: Child }): JSX.Element {
  return <span class={`badge badge-${props.tone}`}>{props.children}</span>;
}

/** A link styled as a button (navigation, not an action). */
export function LinkButton(props: {
  readonly href: string;
  readonly variant?: 'primary' | 'secondary';
  readonly children?: Child;
}): JSX.Element {
  return (
    <a
      class={props.variant === 'secondary' ? 'button button-secondary' : 'button'}
      href={localHref(props.href)}
    >
      {props.children}
    </a>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Tables and facts
// ---------------------------------------------------------------------------------------------------------------

export interface Column<T> {
  readonly header: string;
  readonly cell: (row: T) => Child;
}

export interface DataTableProps<T> {
  readonly caption: string;
  readonly columns: readonly Column<T>[];
  readonly rows: readonly T[];
  /** Shown in one cell when there are no rows. */
  readonly empty: string;
}

/** A table with a caption and column headers; scrolls sideways on narrow screens instead of overflowing the page. */
export function DataTable<T>(props: DataTableProps<T>): JSX.Element {
  return (
    <section class="table-wrap" aria-label={props.caption} tabindex={0}>
      <table>
        <caption>{props.caption}</caption>
        <thead>
          <tr>
            {props.columns.map((col) => (
              <th scope="col">{col.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.length === 0 ? (
            <tr>
              <td class="empty" colspan={props.columns.length}>
                {props.empty}
              </td>
            </tr>
          ) : (
            props.rows.map((row) => (
              <tr>
                {props.columns.map((col) => (
                  <td>{col.cell(row)}</td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </section>
  );
}

export function Facts(props: { readonly items: readonly (readonly [string, Child])[] }): JSX.Element {
  return (
    <dl class="facts">
      {props.items.map(([term, value]) => (
        <>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </>
      ))}
    </dl>
  );
}

/** A point in time for people: UTC, minute precision, machine-readable in `datetime`. */
export function Time(props: { readonly at: number }): JSX.Element {
  const iso = new Date(props.at).toISOString();
  return <time datetime={iso}>{`${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`}</time>;
}

/** A titled block. */
export function Card(props: {
  readonly id: string;
  readonly title: string;
  readonly children?: Child;
}): JSX.Element {
  return (
    <section class="card" aria-labelledby={`${props.id}-heading`}>
      <h2 id={`${props.id}-heading`}>{props.title}</h2>
      {props.children}
    </section>
  );
}

/** What a list shows when it has nothing: what is missing and, optionally, the one way to add it. */
export function EmptyState(props: {
  readonly message: string;
  readonly action?: { readonly href: string; readonly label: string } | undefined;
}): JSX.Element {
  return (
    <div class="empty-state">
      <p>{props.message}</p>
      {props.action ? <LinkButton href={props.action.href}>{props.action.label}</LinkButton> : null}
    </div>
  );
}

/** The summary of a rejected form, above the fields (announced as an alert). */
export function FormErrors(props: { readonly message: string | null | undefined }): JSX.Element | null {
  if (!props.message) return null;
  return (
    <div class="form-errors" role="alert">
      <p>{props.message}</p>
    </div>
  );
}

export interface RadioOption {
  readonly value: string;
  readonly label: string;
}

/** A group of radio buttons in a fieldset; the first option is checked unless `value` names another. */
export function RadioGroup(props: {
  readonly name: string;
  readonly legend: string;
  readonly options: readonly RadioOption[];
  readonly value?: string | undefined;
}): JSX.Element {
  const selected = props.options.some((o) => o.value === props.value) ? props.value : props.options[0]?.value;
  return (
    <fieldset class="field">
      <legend>{props.legend}</legend>
      {props.options.map((o, i) => (
        <div class="radio">
          <input
            type="radio"
            id={`${props.name}-${i}`}
            name={props.name}
            value={o.value}
            checked={o.value === selected}
          />
          <label for={`${props.name}-${i}`}>{o.label}</label>
        </div>
      ))}
    </fieldset>
  );
}
