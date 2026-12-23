// SPDX-License-Identifier: Apache-2.0
// Compares a live schema with the committed snapshot and sorts the changes by what they mean for our documents
// (P9-09): `breaking` (a document no longer validates, or something it selects or sends changed incompatibly),
// `review` (it touches what we use without breaking it) and `other` (nothing we use). Pure, for unit tests.
import {
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isNonNullType,
  isObjectType,
  isRequiredArgument,
  isRequiredInputField,
  isUnionType,
  Kind,
  parse,
  TypeInfo,
  typeFromAST,
  validate,
  visit,
  visitWithTypeInfo,
} from 'graphql';

export interface Document {
  readonly name: string;
  readonly query: string;
}

export interface Drift {
  readonly breaking: readonly string[];
  readonly review: readonly string[];
  readonly other: readonly string[];
}

/** What our documents touch, as schema coordinates: `Type`, `Type.field`, `Type.field(arg:)`. */
export interface Surface {
  readonly used: ReadonlySet<string>;
  /** Input types sent by a mutation: a new field there would be dropped by a write (ADR-0021). */
  readonly written: ReadonlySet<string>;
}

export function surfaceOf(schema: GraphQLSchema, documents: readonly Document[]): Surface {
  const used = new Set<string>();
  const written = new Set<string>();
  const addInput = (type: GraphQLInputType, mutation: boolean): void => {
    const named = getNamedType(type);
    if (mutation && isInputObjectType(named) && !written.has(named.name)) written.add(named.name);
    else if (used.has(named.name)) return;
    used.add(named.name);
    if (!isInputObjectType(named)) return;
    for (const field of Object.values(named.getFields())) {
      used.add(`${named.name}.${field.name}`);
      addInput(field.type, mutation);
    }
  };
  for (const document of documents) {
    const ast = parse(document.query);
    const info = new TypeInfo(schema);
    let mutation = false;
    visit(
      ast,
      visitWithTypeInfo(info, {
        OperationDefinition(node) {
          mutation = node.operation === 'mutation';
        },
        VariableDefinition(node) {
          const type = typeFromAST(schema, node.type as never) as GraphQLInputType | undefined;
          if (type !== undefined) addInput(type, mutation);
        },
        Field(node) {
          const parent = info.getParentType();
          const field = info.getFieldDef();
          if (!parent || !field || node.name.value.startsWith('__')) return;
          used.add(parent.name);
          used.add(`${parent.name}.${field.name}`);
          used.add(getNamedType(field.type).name);
        },
        Argument(node) {
          const parent = info.getParentType();
          const field = info.getFieldDef();
          if (parent && field && info.getDirective() == null)
            used.add(`${parent.name}.${field.name}(${node.name.value}:)`);
        },
        InlineFragment(node) {
          if (node.typeCondition?.kind === Kind.NAMED_TYPE) used.add(node.typeCondition.name.value);
        },
      }),
    );
  }
  return { used, written };
}

const kindOf = (type: GraphQLNamedType): string =>
  isObjectType(type)
    ? 'object'
    : isInterfaceType(type)
      ? 'interface'
      : isInputObjectType(type)
        ? 'input'
        : isEnumType(type)
          ? 'enum'
          : isUnionType(type)
            ? 'union'
            : 'scalar';

/** Names present on one side only, and on both. */
function split(before: Iterable<string>, after: Iterable<string>) {
  const a = new Set(before);
  const b = new Set(after);
  return {
    removed: [...a].filter((n) => !b.has(n)).sort(),
    added: [...b].filter((n) => !a.has(n)).sort(),
    kept: [...a].filter((n) => b.has(n)).sort(),
  };
}

export function compareSchemas(
  before: GraphQLSchema,
  after: GraphQLSchema,
  documents: readonly Document[],
): Drift {
  const { used, written } = surfaceOf(before, documents);
  const breaking: string[] = [];
  const review: string[] = [];
  const other: string[] = [];
  /** `serious` when the change concerns something we use, `mild` when it does but nothing can break. */
  const report = (text: string, serious: boolean, mild = false): void => {
    (serious ? breaking : mild ? review : other).push(text);
  };

  for (const document of documents) {
    for (const error of validate(after, parse(document.query)))
      breaking.push(`${document.name} is no longer valid: ${error.message}`);
  }

  const names = (schema: GraphQLSchema) =>
    Object.keys(schema.getTypeMap()).filter((n) => !n.startsWith('__'));
  const types = split(names(before), names(after));
  for (const name of types.removed) report(`Type ${name} was removed.`, used.has(name));
  for (const name of types.added) report(`Type ${name} was added.`, false);

  /** A change of the type of a field or argument: compatible when it only got stricter (output) or looser (input). */
  const retyped = (where: string, was: unknown, is: unknown, input: boolean, ours: boolean): void => {
    const a = String(was);
    const b = String(is);
    if (a === b) return;
    const [strict, loose] = input ? [was, b] : [is, a];
    const compatible = isNonNullType(strict) && String(strict.ofType) === loose;
    report(`${where} changed type from ${a} to ${b}.`, ours && !compatible, ours && compatible);
  };

  for (const name of types.kept) {
    const a = before.getType(name) as GraphQLNamedType;
    const b = after.getType(name) as GraphQLNamedType;
    if (kindOf(a) !== kindOf(b)) {
      report(`Type ${name} changed from ${kindOf(a)} to ${kindOf(b)}.`, used.has(name));
      continue;
    }
    if (isEnumType(a) && isEnumType(b)) {
      const values = split(
        a.getValues().map((v) => v.name),
        b.getValues().map((v) => v.name),
      );
      for (const v of values.removed) report(`Enum value ${name}.${v} was removed.`, used.has(name));
      for (const v of values.added) report(`Enum value ${name}.${v} was added.`, false, used.has(name));
    }
    if (isUnionType(a) && isUnionType(b)) {
      const members = split(
        a.getTypes().map((t) => t.name),
        b.getTypes().map((t) => t.name),
      );
      for (const m of members.removed)
        report(`${m} was removed from union ${name}.`, used.has(m), used.has(name));
      for (const m of members.added) report(`${m} was added to union ${name}.`, false, used.has(name));
    }
    if ((isObjectType(a) || isInterfaceType(a)) && (isObjectType(b) || isInterfaceType(b))) {
      const interfaces = split(
        a.getInterfaces().map((t) => t.name),
        b.getInterfaces().map((t) => t.name),
      );
      for (const i of interfaces.removed)
        report(`${name} no longer implements ${i}.`, used.has(name) && used.has(i), used.has(name));
      for (const i of interfaces.added) report(`${name} now implements ${i}.`, false, used.has(name));
      const was = a.getFields();
      const is = b.getFields();
      const fields = split(Object.keys(was), Object.keys(is));
      for (const f of fields.removed) report(`Field ${name}.${f} was removed.`, used.has(`${name}.${f}`));
      for (const f of fields.added) report(`Field ${name}.${f} was added.`, false);
      for (const f of fields.kept) {
        const x = was[f] as (typeof was)[string];
        const y = is[f] as (typeof is)[string];
        const coordinate = `${name}.${f}`;
        const ours = used.has(coordinate);
        retyped(`Field ${coordinate}`, x.type, y.type, false, ours);
        const args = split(
          x.args.map((v) => v.name),
          y.args.map((v) => v.name),
        );
        for (const n of args.removed)
          report(`Argument ${coordinate}(${n}:) was removed.`, used.has(`${coordinate}(${n}:)`));
        for (const n of args.added) {
          const required = y.args.some((v) => v.name === n && isRequiredArgument(v));
          report(
            `${required ? 'Required' : 'Optional'} argument ${coordinate}(${n}:) was added.`,
            required && ours,
          );
        }
        for (const n of args.kept) {
          retyped(
            `Argument ${coordinate}(${n}:)`,
            x.args.find((v) => v.name === n)?.type,
            y.args.find((v) => v.name === n)?.type,
            true,
            used.has(`${coordinate}(${n}:)`),
          );
        }
      }
    }
    if (isInputObjectType(a) && isInputObjectType(b)) {
      const was = a.getFields();
      const is = b.getFields();
      const fields = split(Object.keys(was), Object.keys(is));
      for (const f of fields.removed)
        report(`Input field ${name}.${f} was removed.`, used.has(`${name}.${f}`));
      for (const f of fields.added) {
        const field = is[f] as (typeof is)[string];
        const required = isRequiredInputField(field);
        const kind = required ? 'Required' : 'Optional';
        report(
          `${kind} input field ${name}.${f} was added${written.has(name) ? ' (a write would not send it back)' : ''}.`,
          written.has(name) || (required && used.has(name)),
          used.has(name),
        );
      }
      for (const f of fields.kept)
        retyped(`Input field ${name}.${f}`, was[f]?.type, is[f]?.type, true, used.has(`${name}.${f}`));
    }
  }
  return { breaking, review, other };
}
