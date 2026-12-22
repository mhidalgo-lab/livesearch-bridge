// SPDX-License-Identifier: Apache-2.0
// The consent page of `/oauth/authorize` (ADR-0019, P6-04): which client, which redirect host, which workspace and
// which tools. Everything the client chose (its name) is untrusted text and only ever escaped. The form posts back to
// `/oauth/authorize` with the session's CSRF token; the answer to that post redirects to the client, so the page's CSP
// leaves out `form-action` (Chromium applies it to the redirect).
import { escapeHtml } from '../identity-pages.ts';

export interface ConsentPageInput {
  readonly requestId: string;
  /** The session's synchronizer token, posted as `_csrf`. */
  readonly csrfToken: string;
  /** The client's own name: untrusted, escaped. Null when it gave none. */
  readonly clientName: string | null;
  /** What we can vouch for: the host of a CIMD `client_id` URL, or "a registered client" for DCR. */
  readonly clientOrigin: string;
  readonly clientKind: 'cimd' | 'dcr';
  /** DCR: how long ago it was registered here ("5 minutes ago"); such a client is labelled unverified. */
  readonly registeredAgo?: string;
  /** Where the browser goes next: the redirect URI's host (or scheme, for an app). */
  readonly redirectHost: string;
  readonly workspace: string;
  /** Tool names the token would reach (the person's effective tools). */
  readonly tools: readonly string[];
  /** What the app could do about changes to the store (ADR-0021): nothing, propose them, or also approve them. */
  readonly writes: ConsentWrites;
  /** A connection of this client to this workspace exists and would be replaced. */
  readonly replaces: boolean;
  /** The person holds the most connections allowed and none would be replaced: no Allow button. */
  readonly atCap: boolean;
  readonly maxConnections: number;
  /** Where the person manages their connected apps. */
  readonly connectionsHref: string;
  /** The authorization request, posted back unchanged as hidden fields. */
  readonly fields: ReadonlyArray<readonly [string, string]>;
}

export type ConsentWrites = 'none' | 'propose' | 'approve';

/** The sentence of the consent page about changes. */
export const CONSENT_WRITES_TEXT: Readonly<Record<ConsentWrites, string>> = {
  none: 'It cannot change anything on this server.',
  propose: 'It can propose changes to the store. Nothing is sent until the change is approved.',
  approve:
    'It can propose changes to the store and can approve them itself: the server cannot tell your answer from the answer of an app. Allow only an app you would trust to change the store as you.',
};

const hidden = (name: string, value: string): string =>
  `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;

/** The consent page of the built-in renderer: plain, escaped, no script or style. */
export function builtInConsentPage(p: ConsentPageInput): string {
  const name = p.clientName ?? 'An application';
  const tools =
    p.tools.length === 0
      ? '<p>No tools.</p>'
      : `<ul>${p.tools.map((t) => `<li><code>${escapeHtml(t)}</code></li>`).join('')}</ul>`;
  const replaces = p.replaces
    ? '<p>This replaces the connection this application already has to this workspace.</p>'
    : '';
  const actions = p.atCap
    ? `<p role="alert">You already have ${p.maxConnections} connected apps. Disconnect one in <a href="${escapeHtml(p.connectionsHref)}">Connected apps</a>, then try again.</p>
<form method="post" action="/oauth/authorize">
${hidden('_csrf', p.csrfToken)}
${p.fields.map(([k, v]) => hidden(k, v)).join('\n')}
<p><button type="submit" name="decision" value="deny">Cancel</button></p>
</form>`
    : `<form method="post" action="/oauth/authorize">
${hidden('_csrf', p.csrfToken)}
${p.fields.map(([k, v]) => hidden(k, v)).join('\n')}
<p><button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button></p>
</form>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Connect an application</title>
</head>
<body>
<main>
<h1>Connect an application</h1>
${
  p.clientKind === 'dcr'
    ? `<p role="alert"><strong>Unverified app, registered here ${escapeHtml(p.registeredAgo ?? '')}.</strong> This server cannot confirm who made it. Its name below is its own claim.</p>
<p>An application that calls itself <strong>${escapeHtml(name)}</strong> wants to use the workspace <strong>${escapeHtml(p.workspace)}</strong> as you.</p>`
    : `<p><strong>${escapeHtml(name)}</strong> (published by <code>${escapeHtml(p.clientOrigin)}</code>) wants to use the workspace <strong>${escapeHtml(p.workspace)}</strong> as you.</p>`
}
<p>After you answer, your browser goes to <strong><code>${escapeHtml(p.redirectHost)}</code></strong>. Allow only if you expect that.</p>
<p>It will be able to call these tools:</p>
${tools}
${replaces}
<p>${escapeHtml(CONSENT_WRITES_TEXT[p.writes])} You can disconnect it at any time in Connected apps.</p>
${actions}
<p><small>Request ${escapeHtml(p.requestId)}</small></p>
</main>
</body>
</html>
`;
}
