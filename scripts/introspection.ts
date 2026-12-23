// SPDX-License-Identifier: Apache-2.0
// The introspection query of the schema snapshot (`pnpm schema:snapshot`) and of the drift watch
// (`pnpm schema:drift`). It reads the shape of the API (types, fields, arguments), never store data.
export const INTROSPECTION = `query LbIntrospection {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    directives { name locations args { name defaultValue type { ...T } } }
    types {
      kind name
      interfaces { ...T }
      fields(includeDeprecated: true) { name args { name defaultValue type { ...T } } type { ...T } }
      inputFields { name defaultValue type { ...T } }
      enumValues(includeDeprecated: true) { name }
      possibleTypes { name }
    }
  }
}
fragment T on __Type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }`;
