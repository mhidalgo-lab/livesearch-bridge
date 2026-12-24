// SPDX-License-Identifier: Apache-2.0
// Moving scopes between a YAML file, `serve` and a Worker (ADR-0026). One document, `livesearch-bridge-scopes`,
// names scopes and the credentials they use. It holds keys only when the CLI built it for an encrypted bundle or read
// them from the environment of a YAML file. Import validates everything, then writes one batch. Nothing here logs or
// echoes a key.
import {
  type KeyRing,
  open,
  openAdminKeyPair,
  SealError,
  seal,
  sealAdminKeyPair,
} from '@livesearch-bridge/auth';
import {
  AdminKeyTooSmallError,
  type Clock,
  importAdminPrivateKey,
  PEM_PROBLEM_TEXT,
  parsePkcs8Pem,
  type Random,
  Secret,
  uuidV4,
} from '@livesearch-bridge/core';
import {
  type Audited,
  type CredentialRow,
  type ScopeImportInput,
  type ScopeRow,
  type Storage,
  StorageConflictError,
} from '@livesearch-bridge/storage';
import { z } from 'zod';
import { AdminError, conflict, invalid } from './errors.ts';
import * as S from './schemas.ts';
import { checkedScope, configJson } from './scope-config.ts';

export const SCOPES_FORMAT = 'livesearch-bridge-scopes';
/** Most scopes in one document. */
const MAX_SCOPES = 100;

const storefrontEntry = z.strictObject({
  name: S.slugName,
  kind: z.literal('storefront-key'),
  key: S.keyText.optional(),
});
const adminEntry = z.strictObject({
  name: S.slugName,
  kind: z.literal('admin-key-pair'),
  gateway: z.enum(['production', 'sandbox']),
  apiKey: S.keyText.optional(),
  privateKey: S.privateKeyText.optional(),
});

export const scopesDocument = z.strictObject({
  format: z.literal(SCOPES_FORMAT),
  version: z.literal(1),
  scopes: z
    .array(
      z.strictObject({
        name: S.slugName,
        config: S.scopeConfig,
        /** Names of entries of `credentials`; a Commerce Optimizer scope has none. */
        credential: S.slugName.nullable(),
        adminCredential: S.slugName.nullable().default(null),
        /** Informative: an import never allows writes. */
        adminWrites: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(MAX_SCOPES),
  credentials: z.array(z.discriminatedUnion('kind', [storefrontEntry, adminEntry])).max(200),
});
export type ScopesDocument = z.infer<typeof scopesDocument>;
type CredentialEntry = ScopesDocument['credentials'][number];

export const configImportBody = z.strictObject({
  document: scopesDocument,
  replace: z
    .boolean()
    .default(false)
    .describe('Overwrite scopes, and keys carried by the document, that already exist under the same name.'),
  withAdminKeys: z
    .boolean()
    .default(false)
    .describe(
      'Also attach (and create) the admin key pairs. Off: they are left out and listed in the answer.',
    ),
});
export const configExportBody = z.strictObject({
  scopes: z.array(S.slugName).min(1).max(MAX_SCOPES).optional(),
});

const names = z.array(z.string());
export const configImportResult = z.object({
  scopes: z.object({ created: names, replaced: names }),
  credentials: z.object({ created: names, replaced: names, reused: names }),
  adminSkipped: names.describe('Scopes whose admin key pair was not attached (`withAdminKeys` off).'),
  adminDetached: names.describe(
    'Replaced scopes that lost their admin key pair: their configuration changed.',
  ),
  writesTurnedOff: names.describe('Scopes that allowed writes before and no longer do.'),
});
export type ConfigImportResult = z.infer<typeof configImportResult>;

// ---- export ----------------------------------------------------------------------------------------------------

/**
 * The document of the named scopes (default: all). Without `ring` it carries no key at all. With `ring`, storefront
 * keys, and admin keys only with `adminKeys`: the caller must put such a document in an encrypted bundle and nowhere
 * else.
 */
export async function exportScopes(
  storage: Pick<Storage, 'listScopes' | 'listCredentials'>,
  options: { readonly names?: readonly string[]; readonly ring?: KeyRing; readonly adminKeys?: boolean } = {},
): Promise<ScopesDocument> {
  const [scopes, credentials] = await Promise.all([storage.listScopes(), storage.listCredentials()]);
  const wanted = options.names === undefined ? undefined : new Set(options.names);
  const chosen = scopes.filter((s) => wanted === undefined || wanted.has(s.name));
  if (wanted !== undefined && chosen.length !== wanted.size)
    throw invalid('One of the scopes does not exist.');
  if (chosen.length === 0) throw invalid('There is no scope to export.');
  if (chosen.length > MAX_SCOPES)
    throw invalid(`One document holds at most ${MAX_SCOPES} scopes: name the ones to export (scopes).`);
  const byId = new Map(credentials.map((c) => [c.id, c]));
  const entries = new Map<string, CredentialEntry>();
  const entry = async (id: string | null | undefined): Promise<string | null> => {
    const c = id == null ? undefined : byId.get(id);
    if (c === undefined) return null;
    if (!entries.has(c.name)) entries.set(c.name, await exportCredential(c, options));
    return c.name;
  };
  const out: ScopesDocument['scopes'] = [];
  for (const s of chosen) {
    out.push({
      name: s.name,
      config: JSON.parse(s.config) as ScopesDocument['scopes'][number]['config'],
      credential: await entry(s.credentialId),
      adminCredential: await entry(s.adminCredentialId),
      ...(s.adminWrites === true ? { adminWrites: true } : {}),
    });
  }
  const parsed = scopesDocument.safeParse({
    format: SCOPES_FORMAT,
    version: 1,
    scopes: out,
    credentials: [...entries.values()],
  });
  if (!parsed.success) throw conflict('A stored scope is not valid, so it cannot be exported.');
  return parsed.data;
}

async function exportCredential(
  c: CredentialRow,
  options: { readonly ring?: KeyRing; readonly adminKeys?: boolean },
): Promise<CredentialEntry> {
  const { ring } = options;
  try {
    if (c.kind === 'admin-key-pair') {
      const base = { name: c.name, kind: c.kind, gateway: c.gateway ?? 'production' } as const;
      if (ring === undefined || options.adminKeys !== true) return base;
      const pair = await openAdminKeyPair(ring, c.id, c.sealed);
      return { ...base, apiKey: pair.apiKey.reveal(), privateKey: pair.privateKey.reveal() };
    }
    if (ring === undefined) return { name: c.name, kind: c.kind };
    return { name: c.name, kind: c.kind, key: (await open(ring, 'storefront-key', c.id, c.sealed)).reveal() };
  } catch (error) {
    if (error instanceof SealError) {
      throw conflict(`Credential "${c.name}" cannot be opened with the configured master keys.`);
    }
    throw error;
  }
}

// ---- import ----------------------------------------------------------------------------------------------------

export interface ConfigImportDeps {
  readonly storage: Pick<Storage, 'listScopes' | 'listCredentials' | 'applyScopeImport'>;
  readonly ring: KeyRing;
  readonly clock: Clock;
  readonly random: Random;
  audited(name: string, target: string | null): Audited;
}

const repeated = (values: readonly string[]): boolean => new Set(values).size !== values.length;
const list = (values: readonly string[]): string => values.map((v) => `"${v}"`).join(', ');

interface Resolved {
  readonly id: string;
  /** The plain key (storefront) or API key (admin), when known, to tell the two apart. */
  readonly plain: () => Promise<string>;
  /** The stored secret changes (a replaced key). */
  readonly replaced: boolean;
}

export async function importScopes(
  deps: ConfigImportDeps,
  input: z.infer<typeof configImportBody>,
): Promise<ConfigImportResult> {
  const { document, replace, withAdminKeys } = input;
  const now = deps.clock.now();
  const [scopeRows, credentialRows] = await Promise.all([
    deps.storage.listScopes(),
    deps.storage.listCredentials(),
  ]);
  const existingScopes = new Map(scopeRows.map((s) => [s.name, s]));
  const existing = new Map(credentialRows.map((c) => [c.name, c]));
  const inDocument = new Set(document.scopes.map((s) => s.name));

  // ---- the document by itself
  if (repeated(document.scopes.map((s) => s.name))) throw invalid('The document names a scope twice.');
  if (repeated(document.credentials.map((c) => c.name)))
    throw invalid('The document names a credential twice.');
  const entries = new Map(document.credentials.map((c) => [c.name, c]));
  const used = new Set<string>();
  for (const s of document.scopes) {
    const optimizer = s.config.api === 'optimizer';
    if (optimizer && (s.credential !== null || s.adminCredential !== null)) {
      throw invalid(`Scope "${s.name}": a Commerce Optimizer scope takes no credential.`);
    }
    if (!optimizer && s.credential === null) throw invalid(`Scope "${s.name}": a credential is required.`);
    for (const [ref, kind] of [
      [s.credential, 'storefront-key'],
      [s.adminCredential, 'admin-key-pair'],
    ] as const) {
      if (ref === null) continue;
      if (entries.get(ref)?.kind !== kind) {
        throw invalid(`Scope "${s.name}": "${ref}" is not a ${kind} listed in the document.`);
      }
      used.add(ref);
    }
  }
  if (document.credentials.some((c) => !used.has(c.name))) {
    throw invalid('The document lists a credential that no scope uses.');
  }

  // ---- collisions, before any key is touched
  const taken = document.scopes.map((s) => s.name).filter((n) => existingScopes.has(n));
  const carried = document.credentials.filter(
    (c) =>
      (c.kind === 'storefront-key' ? c.key !== undefined : withAdminKeys && c.apiKey !== undefined) &&
      existing.has(c.name),
  );
  if (!replace && (taken.length > 0 || carried.length > 0)) {
    throw conflict(
      `Already here: ${[
        ...(taken.length > 0 ? [`scope ${list(taken)}`] : []),
        ...(carried.length > 0 ? [`credential ${list(carried.map((c) => c.name))}`] : []),
      ].join('; ')}. Nothing was imported. Ask to replace them, or remove them from the document.`,
    );
  }

  // ---- credentials
  const resolved = new Map<string, Resolved>();
  const create: CredentialRow[] = [];
  const update: CredentialRow[] = [];
  const reused: string[] = [];
  const missing: string[] = [];
  for (const c of document.credentials) {
    const admin = c.kind === 'admin-key-pair';
    if (admin && !withAdminKeys) continue;
    const current = existing.get(c.name);
    if (current !== undefined && current.kind !== c.kind) {
      throw conflict(`Credential "${c.name}" exists here as another kind. Nothing was imported.`);
    }
    if (c.kind === 'admin-key-pair' && (c.apiKey === undefined) !== (c.privateKey === undefined)) {
      throw invalid(`Credential "${c.name}": an admin key pair needs both keys or neither.`);
    }
    const secret = c.kind === 'storefront-key' ? c.key : c.apiKey;
    if (secret === undefined) {
      if (current === undefined || (c.kind === 'admin-key-pair' && current.gateway !== c.gateway)) {
        missing.push(`"${c.name}" (${c.kind}${c.kind === 'admin-key-pair' ? `, ${c.gateway} gateway` : ''})`);
        continue;
      }
      reused.push(c.name);
      resolved.set(c.name, { id: current.id, plain: () => storedKey(deps.ring, current), replaced: false });
      continue;
    }
    if (current !== undefined) {
      const others = scopeRows.filter(
        (s) =>
          (s.credentialId === current.id || s.adminCredentialId === current.id) && !inDocument.has(s.name),
      );
      if (others.length > 0) {
        throw conflict(
          `Credential "${c.name}" is also used by scope ${list(others.map((s) => s.name))}, which is not in the document. Nothing was imported.`,
        );
      }
    }
    const id = current?.id ?? uuidV4(deps.random);
    let sealed: string;
    if (c.kind === 'admin-key-pair') {
      const pem = parsePkcs8Pem(c.privateKey as string);
      if (!pem.ok) throw invalid(`Credential "${c.name}": ${PEM_PROBLEM_TEXT[pem.problem]}.`);
      try {
        await importAdminPrivateKey(pem.der);
      } catch (err) {
        if (err instanceof AdminKeyTooSmallError) throw invalid(`Credential "${c.name}": ${err.message}.`);
        throw invalid(`Credential "${c.name}": the private key is not an RSA key that can sign with RS256.`);
      }
      sealed = await sealAdminKeyPair(deps.ring, id, { apiKey: secret, privateKey: c.privateKey as string });
    } else {
      sealed = await seal(deps.ring, 'storefront-key', id, secret);
    }
    const row: CredentialRow = {
      id,
      name: c.name,
      kind: c.kind,
      gateway: c.kind === 'admin-key-pair' ? c.gateway : null,
      sealed,
      hint: new Secret(secret).hint(),
      status: 'unknown',
      statusCode: null,
      checkedAt: null,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
    (current === undefined ? create : update).push(row);
    resolved.set(c.name, { id, plain: async () => secret, replaced: current !== undefined });
  }
  if (missing.length > 0) {
    throw invalid(
      `The document carries no key for credential ${missing.join(', ')}. Create each one here first, under that name, then import again. Nothing was imported.`,
    );
  }

  // ---- scopes
  const newScopes: ScopeRow[] = [];
  const changedScopes: ScopeImportInput['changedScopes'][number][] = [];
  const adminSkipped: string[] = [];
  const adminDetached: string[] = [];
  const writesTurnedOff: string[] = [];
  for (const s of document.scopes) {
    const config = configJson(checkedScope(s.name, s.config));
    const current = existingScopes.get(s.name);
    const own = s.credential === null ? undefined : (resolved.get(s.credential) as Resolved);
    const given =
      s.adminCredential === null || !withAdminKeys
        ? undefined
        : (resolved.get(s.adminCredential) as Resolved);
    if (s.adminCredential !== null && !withAdminKeys) adminSkipped.push(s.name);
    const credentialId = own?.id ?? null;
    const unchanged =
      current !== undefined && current.config === config && current.credentialId === credentialId;
    // An admin key pair stays only on the configuration it was attached to: its environment id is what pins it to one
    // data space (ADR-0020).
    const adminCredentialId = given?.id ?? (unchanged ? (current.adminCredentialId ?? null) : null);
    if (current?.adminCredentialId != null && adminCredentialId === null) adminDetached.push(s.name);
    const adminRow =
      adminCredentialId === null ? undefined : credentialRows.find((c) => c.id === adminCredentialId);
    // The pair a scope keeps may itself be replaced by this import, through another scope of the document.
    const pair = given ?? (adminRow && resolved.get(adminRow.name));
    const adminKey = pair?.plain ?? (adminRow && (() => storedKey(deps.ring, adminRow)));
    if (own !== undefined && adminKey !== undefined && (await own.plain()) === (await adminKey())) {
      throw invalid(
        `Scope "${s.name}": the admin API key is the same as the storefront API key. They are separate credentials (ADR-0020).`,
      );
    }
    // Writes are never allowed by an import, and do not survive a change of where they would go.
    const keepsWrites =
      current?.adminWrites === true &&
      unchanged &&
      adminCredentialId === (current.adminCredentialId ?? null) &&
      pair?.replaced !== true;
    if (current?.adminWrites === true && !keepsWrites) writesTurnedOff.push(s.name);
    const row: ScopeRow = {
      id: current?.id ?? uuidV4(deps.random),
      name: s.name,
      config,
      credentialId,
      adminCredentialId,
      adminWrites: keepsWrites,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
    if (current === undefined) newScopes.push(row);
    else changedScopes.push({ row, expect: current });
  }

  const write: ScopeImportInput = {
    newCredentials: create,
    changedCredentials: update,
    newScopes,
    changedScopes,
    audits: [
      deps.audited('config.import', null),
      ...create.map((c) => deps.audited(`${credentialAudit(c)}.create`, c.id)),
      ...update.map((c) => deps.audited(`${credentialAudit(c)}.set-key`, c.id)),
      ...newScopes.map((s) => deps.audited('scope.create', s.id)),
      ...changedScopes.map((s) => deps.audited('scope.update', s.row.id)),
    ].map((a) => a.audit),
  };
  try {
    await deps.storage.applyScopeImport(write);
  } catch (error) {
    if (error instanceof StorageConflictError) {
      throw new AdminError(
        409,
        'LB_ADMIN_CONFLICT',
        'The server changed meanwhile. Nothing was imported; try again.',
      );
    }
    throw error;
  }
  return {
    scopes: { created: newScopes.map((s) => s.name), replaced: changedScopes.map((s) => s.row.name) },
    credentials: { created: create.map((c) => c.name), replaced: update.map((c) => c.name), reused },
    adminSkipped,
    adminDetached,
    writesTurnedOff,
  };
}

const credentialAudit = (c: CredentialRow): string =>
  c.kind === 'admin-key-pair' ? 'admin-credential' : 'credential';

async function storedKey(ring: KeyRing, c: CredentialRow): Promise<string> {
  try {
    return c.kind === 'admin-key-pair'
      ? (await openAdminKeyPair(ring, c.id, c.sealed)).apiKey.reveal()
      : (await open(ring, 'storefront-key', c.id, c.sealed)).reveal();
  } catch (error) {
    if (error instanceof SealError) {
      throw conflict(`Credential "${c.name}" cannot be opened with the configured master keys.`);
    }
    throw error;
  }
}
