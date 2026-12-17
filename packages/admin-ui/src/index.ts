// SPDX-License-Identifier: Apache-2.0
// The admin panel: server-rendered, strict CSP, web runtime (ADR-0017). The host (`@livesearch-bridge/http-app`) mounts
// `createAdminUi(deps)` at `/admin` behind its session middleware and renders `/auth/*` with `authPages`.
export { ADMIN_UI_BASE, createAdminUi } from './app.ts';
export { ASSET_BASE, ASSET_CACHE_CONTROL, assetResponse, findAsset } from './assets.ts';
export { authPages, DEFAULT_NEXT, safeNext } from './auth-pages.tsx';
export {
  Badge,
  Button,
  Card,
  Checkbox,
  CONFIRM_FIELD,
  ConfirmAction,
  CSRF_FIELD,
  DataTable,
  Document,
  EmptyState,
  Facts,
  Flash,
  Form,
  FormErrors,
  Layout,
  LinkButton,
  localHref,
  NAV_ITEMS,
  Nav,
  navFor,
  Pager,
  QueryForm,
  RadioGroup,
  SecretOnce,
  SelectField,
  SignOut,
  TextAreaField,
  TextField,
  Time,
} from './components.tsx';
export { FLASH_MESSAGES, type FlashCode } from './flash.ts';
export {
  type AuthPageKind,
  authPageHeaders,
  PERMISSIONS_POLICY,
  UI_CSP,
  UI_CSP_REDIRECT_FORM,
  UI_PAGE_HEADERS,
  UI_PAGE_HEADERS_REDIRECT_FORM,
  UI_REFERRER_POLICY,
} from './headers.ts';
export type { FormErrorSummary, FormHandler, PageContext, PageHandler, UiKit, VerifiedForm } from './kit.ts';
export {
  adminPath,
  createUiKit,
  cursorHref,
  errorCodeOf,
  formErrors,
  needsReauth,
  pagerLinks,
  readCursor,
  reauthHref,
} from './kit.ts';
export { errorPage, htmlResponse, MessagePage, notFoundPage, renderDocument } from './pages.tsx';
export type {
  AdminUiDeps,
  ApiMethod,
  ApiResult,
  AuthPageRenderer,
  AuthProviderLink,
  ConsentPageInput,
  PanelContext,
  PanelRole,
  PanelViewer,
} from './types.ts';
