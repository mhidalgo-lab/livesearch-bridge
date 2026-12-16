# @livesearch-bridge/admin-ui

Server-rendered admin panel and sign-in pages (ADR-0017). Private package, web runtime, depends only on `hono`.

## Using it from the host

```ts
app.route('/admin', createAdminUi({ panel, api, publicUrl, version, now }));
// /auth/* pages: authPages.signIn(...) etc. plus the headers from authPageHeaders('signIn' | 'setup' | 'reauth' | 'error')
```

- `panel(c)` returns the `PanelContext` the host's session middleware set, or `undefined` (the panel then redirects to
  `/auth/login?next=`).
- `api(c, method, '/admin/v1/...', body)` calls the admin REST API in-process as the signed-in person.
- The host checks CSRF and `Origin` before routing to the panel. The kit checks the `_csrf` field again.
- `/admin/assets/:file` must be reachable without a session (the sign-in pages use it); `assetResponse(file)` answers it.
- Read bodies through Hono's `c.req` (not `c.req.raw`) so the kit can read a form the host already read.

## Adding a screen

1. Create `src/screens/<name>.tsx` exporting `register<Name>(ui: Hono, kit: UiKit)` and call it in `registerScreens`
   (`src/app.ts`), before the catch-all.
2. A page: `ui.get('/x', kit.page('admin', (c, page) => page.html(<Layout title="X" panel={page.panel} current="/admin/x" flash={page.flash}>...</Layout>)))`.
   Roles: `member` < `admin` < `owner`; a lower role gets the 403 page.
3. A form: render it with `<Form action="/admin/x" csrf={panel.csrfToken}>` (it adds the hidden `_csrf`), handle it with
   `ui.post('/x', kit.form('admin', async (c, form) => { ... }))`. `form.fields` holds the fields without `_csrf`.
4. Talk to the server with `kit.api(c, 'POST', adminPath`/admin/v1/things/${id}`, body, form)`. Values in `adminPath`
   are percent-encoded as one segment each. Changes need the verified `form` of the same request.
5. Finish a post with `kit.redirect('/admin/x', 'saved')` (303 plus a flash code) or, when the API refused,
   `kit.fail(c, result, '/admin/x')`: `LB_ADMIN_REAUTH_REQUIRED` becomes a 303 to `/auth/reauth?next=`, a lost session goes to
   sign-in, anything else redirects back with a fixed message. To show field errors on the form instead, render
   `formErrors(result.body)` (`message` for `<FormErrors>`, `fields[name]` for a field's `error`).
6. Add an entry to `NAV_ITEMS` in `src/components.tsx` with its least role.
7. Flash messages carry a code from the fixed catalogue in `src/flash.ts`; add new messages there, never text from a
   request.
8. Lists are keyset-paged: read `readCursor(c)`, pass it to the API, and build the links with
   `pagerLinks(path, { next, prev }, otherParams)` for `<Pager>`. Cursors are opaque and always percent-encoded.

Components: `Layout`, `Form`, `TextField`, `TextAreaField`, `SelectField`, `RadioGroup`, `Checkbox`, `Button`,
`ConfirmAction` (works without script; the script adds a confirm dialog through `data-confirm`), `QueryForm`,
`DataTable`, `EmptyState`, `Facts`, `Card`, `Badge`, `LinkButton`, `Pager`, `SecretOnce` (copy button), `Time`.

## Rules

- No `raw()`, `html` helper or `dangerouslySetInnerHTML` (`pnpm lint` fails). No inline `<script>` or `style=`; styles
  go in `assets/admin.css`, behaviour in `assets/admin.js`, then run `pnpm ui:assets` (the generated module is checked
  by `pnpm lint`).
- Links and form actions go through `localHref`: same-origin paths only.
- Every screen works without JavaScript.
