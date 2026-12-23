// SPDX-License-Identifier: Apache-2.0

export { AlreadyInitialisedError, createFirstOwner, type FirstOwnerResult } from './bootstrap.ts';
export { AdminCode, AdminError } from './errors.ts';
export { type OwnerInput, parseOwnerInput } from './input.ts';
export { dcrEnabled, OAUTH_DCR_SETTING } from './oauth-settings.ts';
export { type AdminDeps, adminOpenApi, adminRoutes } from './routes.ts';
export {
  type ConfigImportResult,
  exportScopes,
  SCOPES_FORMAT,
  type ScopesDocument,
  scopesDocument,
} from './scope-transfer.ts';
export {
  ExportError,
  type ExportResult,
  exportBundle,
  type ImportResult,
  importBundle,
  MAX_IMPORT_STATEMENTS,
} from './transfer.ts';
export { type CheckResult, checkKey, type ProbeFn, validateCredential } from './validate.ts';
