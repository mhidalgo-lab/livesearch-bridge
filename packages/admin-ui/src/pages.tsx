// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// Whole pages: rendering to a complete HTML document and response with the panel's headers, and the message, error and
// not-found pages every screen shares.
import type { Child } from 'hono/jsx';
import type { JSX } from 'hono/jsx/jsx-runtime';
import { Layout, type LayoutProps, localHref } from './components.tsx';
import { UI_PAGE_HEADERS } from './headers.ts';
import type { PanelContext } from './types.ts';

type HeaderInit = Readonly<Record<string, string>> | readonly (readonly [string, string])[];

/** Render a document synchronously (no async components in the panel) with the doctype. */
export function renderDocument(node: JSX.Element): string {
  const out = (node as unknown as { toString(): string | Promise<string> }).toString();
  if (typeof out !== 'string') throw new TypeError('admin UI components must render synchronously');
  return `<!doctype html>${out}`;
}

/** An HTML response with the panel's headers (plus `extra`, e.g. `Set-Cookie`). */
export function htmlResponse(node: JSX.Element, status = 200, extra: HeaderInit = {}): Response {
  const headers = new Headers(UI_PAGE_HEADERS);
  for (const [k, v] of Array.isArray(extra) ? extra : Object.entries(extra)) {
    // Only cookies repeat; any other header a page passes replaces the default (a second CSP would be a second policy).
    if (k.toLowerCase() === 'set-cookie') headers.append(k, v);
    else headers.set(k, v);
  }
  return new Response(renderDocument(node), { status, headers });
}

export interface MessagePageProps extends Pick<LayoutProps, 'panel'> {
  readonly title: string;
  readonly paragraphs: readonly string[];
  readonly link?: { readonly href: string; readonly label: string } | undefined;
  /** Shown so a person can quote it to whoever reads the logs. Nothing else about a failure is shown. */
  readonly requestId?: string | undefined;
  readonly children?: Child;
}

/** A plain page with a title, a few sentences, an optional link and the request id. */
export function MessagePage(props: MessagePageProps): JSX.Element {
  return (
    <Layout title={props.title} panel={props.panel}>
      {props.paragraphs.map((p) => (
        <p>{p}</p>
      ))}
      {props.children}
      {props.link ? (
        <p>
          <a href={localHref(props.link.href)}>{props.link.label}</a>
        </p>
      ) : null}
      {props.requestId ? (
        <p class="muted">
          <small>
            Request id: <code>{props.requestId}</code>
          </small>
        </p>
      ) : null}
    </Layout>
  );
}

const ERROR_TEXT: Readonly<Record<number, { title: string; text: string }>> = {
  403: {
    title: 'Not allowed',
    text: 'You do not have access to this page, or the request did not come from this site.',
  },
  404: { title: 'Page not found', text: 'There is no admin page at this address.' },
  413: { title: 'Request too large', text: 'The form you sent is too large.' },
  415: { title: 'Unsupported request', text: 'Send the form from the admin pages.' },
  429: {
    title: 'Too many requests',
    text: 'Too many requests from this address. Wait a minute, then try again.',
  },
  500: { title: 'Something went wrong', text: 'The page could not be shown. Try again in a moment.' },
  503: { title: 'Unavailable', text: 'The service is unavailable right now. Try again in a moment.' },
};

/** Fixed text for an HTTP status (no exception message, no stack). */
export function errorText(status: number): { readonly title: string; readonly text: string } {
  return ERROR_TEXT[status] ?? (ERROR_TEXT[500] as { title: string; text: string });
}

/** The error page for `status`: fixed text only, plus the request id. */
export function errorPage(status: number, requestId: string | undefined, panel?: PanelContext): Response {
  const known = errorText(status);
  return htmlResponse(
    <MessagePage
      title={known.title}
      paragraphs={[known.text]}
      panel={panel}
      requestId={requestId}
      link={panel ? { href: '/admin', label: 'Back to the overview' } : undefined}
    />,
    status,
  );
}

/** The signed-in "page not found". */
export const notFoundPage = (panel: PanelContext): Response => errorPage(404, panel.requestId, panel);
