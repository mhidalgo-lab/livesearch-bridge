---
id: P5-03
title: Admin UI scaffold
status: done
depends: [P5-02]
adr: ADR-0004
---

# P5-03: Admin UI scaffold

`packages/admin-ui` with server-rendered Hono JSX and a strict CSP; works on a phone.

## Acceptance

- [x] No inline scripts; strict CSP; no third-party assets
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Notes

- The CSP is stricter than the nonce-based policy this task first named: no inline script or style exists at all, so no
  nonce is needed (ADR-0017). A test scans every rendered page for inline script, `<style>`, `style=` and `on*=`
  attributes, `javascript:` links and absolute URLs.
- Sign-in pages whose form posts to a route that redirects to an identity provider (setup, re-authentication) use the
  policy without `form-action`; `authPageHeaders(kind)` picks the headers.
- No changeset: nothing a user of the npm package can see changes until the host mounts the panel (P5-02, P5-04).
  THREAT_MODEL.md gets the panel threats with the sign-in and session work (P5-09).
- Left to the host: mount `createAdminUi` behind the session middleware, serve `/admin/assets/*` without a session,
  render `/auth/*` with `authPages` and `authPageHeaders`, and read request bodies through Hono's `c.req` so the kit can
  read them again.
