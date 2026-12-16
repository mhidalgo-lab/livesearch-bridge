// SPDX-License-Identifier: Apache-2.0
// What no page may contain: inline script or style, inline event handlers, javascript: URLs, third-party assets.
// Works on tags only (Hono escapes `<`, `>`, `&` and quotes in text and attribute values, so a tag never contains
// a `>` that is not its end): escaped hostile text that merely looks like markup is not a finding.

/** Problems found in one rendered page (empty when it is clean). */
export function pageProblems(html: string): string[] {
  const problems: string[] = [];
  for (const m of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=>]+(?:="[^"]*")?)*)\s*\/?>/g)) {
    const tag = (m[1] ?? '').toLowerCase();
    const attrs = [...(m[2] ?? '').matchAll(/([^\s=>]+)(?:="([^"]*)")?/g)].map(
      (a) => [(a[1] ?? '').toLowerCase(), a[2] ?? ''] as const,
    );
    if (tag === 'style') problems.push('<style> element');
    if (tag === 'script') {
      const src = attrs.find(([k]) => k === 'src')?.[1];
      if (src === undefined || !/^\/admin\/assets\/[^/?#]+$/.test(src))
        problems.push(`inline or foreign script: ${m[0]}`);
    }
    for (const [name, value] of attrs) {
      if (name === 'style') problems.push(`style attribute on <${tag}>`);
      if (name.startsWith('on')) problems.push(`inline event handler ${name} on <${tag}>`);
      if (['href', 'src', 'action', 'formaction'].includes(name)) {
        if (/^\s*javascript:/i.test(value)) problems.push(`javascript: URL in ${name}`);
        if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//'))
          problems.push(`absolute URL in ${name}: ${value}`);
      }
    }
  }
  if (!/<\/html>$/.test(html)) problems.push('not a complete document');
  return problems;
}
