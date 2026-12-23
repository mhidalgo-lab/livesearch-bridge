// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { TOOL_GROUPS, type ToolDefinition, type ToolGroup } from './tool.ts';
import { isWriteTool } from './writes/define.ts';

const NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** Input property names that look like secrets: secrets are never tool arguments (THREAT_MODEL T3). */
export const SECRET_FIELD_RE: RegExp =
  /token|api[_-]?key|apikey|password|passwd|secret|authorization|cookie|session|credential|private[_-]?key|signature/i;

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface SelectOptions {
  /** Tool names granted to the caller; undefined: every registered tool of the groups. */
  readonly allowed?: Iterable<string>;
  /** Groups enabled for the caller; undefined: every group. */
  readonly groups?: Iterable<string>;
  /** The per-call upstream request budget: tools whose declared cost exceeds it are hidden. */
  readonly maxCost?: number;
  /**
   * Whether the caller has at least one scope with an admin credential (`ScopeSet.hasAdmin()`). Admin tools are
   * offered only when it is true: left out, it counts as false, so a host that forgets it fails closed (ADR-0020).
   */
  readonly adminAvailable?: boolean;
  /**
   * Whether the host allows writes for this caller and a scope of theirs does too (`ScopeSet.hasWrites()`). The writes
   * group is offered only when it is true; left out, it counts as false (ADR-0021).
   */
  readonly writesAvailable?: boolean;
  /** The host has search quality monitors for this caller (ADR-0022); left out, their tools are not offered. */
  readonly monitorsAvailable?: boolean;
}

/** Every property name anywhere in a JSON Schema. */
export function collectPropertyNames(schema: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (depth > 32 || schema === null || typeof schema !== 'object') return out;
  if (Array.isArray(schema)) {
    for (const s of schema) collectPropertyNames(s, out, depth + 1);
    return out;
  }
  const obj = schema as Record<string, unknown>;
  const props = obj['properties'];
  if (props && typeof props === 'object') {
    for (const [k, v] of Object.entries(props)) {
      out.add(k);
      collectPropertyNames(v, out, depth + 1);
    }
  }
  for (const key of ['items', 'prefixItems', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not']) {
    const v = obj[key];
    if (v && typeof v === 'object') collectPropertyNames(v, out, depth + 1);
  }
  for (const key of ['$defs', 'definitions']) {
    const v = obj[key];
    if (v && typeof v === 'object') for (const d of Object.values(v)) collectPropertyNames(d, out, depth + 1);
  }
  return out;
}

/** The JSON Schema (2020-12) clients see for a tool's input. */
export function inputJsonSchema(def: Pick<ToolDefinition, 'inputSchema'>): Record<string, unknown> {
  return z.toJSONSchema(def.inputSchema, { target: 'draft-2020-12', io: 'input' }) as Record<string, unknown>;
}

/**
 * The catalogue of tool definitions. Immutable after setup: it holds definitions only, never request data. Tools
 * not selected for a caller are not registered on that caller's MCP server, so they are neither listed nor callable.
 */
export class ToolRegistry {
  readonly #tools = new Map<string, ToolDefinition>();

  register(def: ToolDefinition): this {
    if (!NAME_RE.test(def.name) || def.name.length > 64) {
      throw new RegistryError(`Tool name "${def.name}" must be snake_case, at most 64 characters.`);
    }
    if (this.#tools.has(def.name)) throw new RegistryError(`Duplicate tool name "${def.name}".`);
    if (typeof def.title !== 'string' || def.title.trim() === '' || def.title.length > 40) {
      throw new RegistryError(`Tool "${def.name}" needs a title of at most 40 characters.`);
    }
    if (typeof def.description !== 'string' || def.description.trim().length < 20) {
      throw new RegistryError(`Tool "${def.name}" needs a real description (agents choose tools by it).`);
    }
    if (!(TOOL_GROUPS as readonly string[]).includes(def.group)) {
      throw new RegistryError(`Tool "${def.name}" has an unknown group "${String(def.group)}".`);
    }
    if (def.task === true && def.kind !== 'read') {
      throw new RegistryError(`Tool "${def.name}": only read tools may run as tasks (ADR-0025).`);
    }
    if (def.kind !== 'read') {
      if (def.group !== 'writes')
        throw new RegistryError(
          `Tool "${def.name}" is "${def.kind}": only the writes group may write (ADR-0021).`,
        );
      if (!isWriteTool(def))
        throw new RegistryError(`Tool "${def.name}" must be made with defineWriteTool (ADR-0021).`);
      if (!/a person (must|has to) approve/i.test(def.description))
        throw new RegistryError(`Tool "${def.name}": the description must say that a person must approve.`);
    }
    if (!Number.isInteger(def.cost) || def.cost < 0) {
      throw new RegistryError(
        `Tool "${def.name}" needs a cost: a non-negative integer of upstream requests.`,
      );
    }
    const secretLike = [...collectPropertyNames(inputJsonSchema(def))].filter((n) => SECRET_FIELD_RE.test(n));
    if (secretLike.length > 0) {
      throw new RegistryError(
        `Tool "${def.name}" input has secret-like field(s) ${secretLike.join(', ')}: secrets are never tool arguments.`,
      );
    }
    this.#tools.set(def.name, def as ToolDefinition);
    return this;
  }

  get(name: string): ToolDefinition | undefined {
    return this.#tools.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.#tools.values()];
  }

  /** Tools for one caller: registered ∩ granted names ∩ enabled groups ∩ within budget. */
  select(options: SelectOptions = {}): ToolDefinition[] {
    const allowed = options.allowed === undefined ? undefined : new Set(options.allowed);
    const groups = options.groups === undefined ? undefined : new Set<string>(options.groups);
    return this.list().filter(
      (t) =>
        (allowed === undefined || allowed.has(t.name)) &&
        (groups === undefined || groups.has(t.group as ToolGroup)) &&
        (t.group !== 'admin' || options.adminAvailable === true) &&
        (t.group !== 'writes' || options.writesAvailable === true) &&
        (t.requires !== 'monitors' || options.monitorsAvailable === true) &&
        (options.maxCost === undefined || t.cost <= options.maxCost),
    );
  }

  /** Admin tools the caller is granted that are hidden only because no scope has an admin credential. */
  hiddenWithoutAdmin(options: SelectOptions = {}): ToolDefinition[] {
    if (options.adminAvailable === true) return [];
    return this.select({ ...options, adminAvailable: true })
      .filter((t) => t.group === 'admin')
      .sort((x, y) => x.name.localeCompare(y.name));
  }

  /** Granted tools the budget hides (declared cost above it), sorted by name, for `whoami`. */
  hiddenByBudget(options: SelectOptions & { readonly maxCost: number }): ToolDefinition[] {
    const { maxCost, ...rest } = options;
    return this.select(rest)
      .filter((t) => t.cost > maxCost)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
