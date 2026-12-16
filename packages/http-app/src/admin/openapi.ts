// SPDX-License-Identifier: Apache-2.0
// The OpenAPI 3.1 document of the admin API, built from the route table and its zod schemas (P3-09). Deterministic:
// no timestamps, no version of the server (the API version is the path), so the committed copy changes only when the
// API does.
import { z } from 'zod';
import { errorResponse } from './schemas.ts';

export interface RouteDoc {
  readonly method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Hono path, relative to `/admin/v1` (`/users/:id`). */
  readonly path: string;
  readonly id: string;
  readonly summary: string;
  readonly description?: string;
  /** Who may call it, in words. */
  readonly access: string;
  readonly status: 200 | 201 | 204;
  /** Who may call: `admin` (owners and admins, default), `any` (any role of a panel session) or `me` (a panel session only). */
  readonly audience?: 'admin' | 'any' | 'me';
  /** The action needs an authentication in the last 10 minutes when called with a panel session (`true`, or `conditional`). */
  readonly reauth?: boolean | 'conditional';
  readonly params?: z.ZodType;
  readonly query?: z.ZodType;
  readonly body?: z.ZodType;
  readonly bodyOptional?: boolean;
  readonly response?: z.ZodType;
  /** Not behind a device token: the route has its own credential (the bootstrap secret). */
  readonly public?: boolean;
  /** Request headers the route reads. */
  readonly headerParams?: readonly {
    readonly name: string;
    readonly description: string;
    /** Default true. */
    readonly required?: boolean;
  }[];
}

type Json = Record<string, unknown>;

function schemaOf(schema: z.ZodType, io: 'input' | 'output'): Json {
  const { $schema: _s, ...rest } = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io,
    unrepresentable: 'any',
  }) as Json;
  return rest;
}

function parametersOf(schema: z.ZodType, where: 'path' | 'query'): Json[] {
  const js = schemaOf(schema, 'input') as { properties?: Record<string, Json>; required?: string[] };
  return Object.entries(js.properties ?? {}).map(([name, s]) => ({
    name,
    in: where,
    required: where === 'path' || (js.required ?? []).includes(name),
    schema: s,
  }));
}

const ERROR_REF = { $ref: '#/components/schemas/Error' };
const errorBody = (description: string): Json => ({
  description,
  content: { 'application/json': { schema: ERROR_REF } },
});

export function buildOpenApi(routes: readonly RouteDoc[]): Json {
  const paths: Record<string, Record<string, Json>> = {};
  for (const r of routes) {
    const path = r.path.replace(/:([A-Za-z]+)/g, '{$1}');
    const parameters = [
      ...(r.params ? parametersOf(r.params, 'path') : []),
      ...(r.query ? parametersOf(r.query, 'query') : []),
      ...(r.headerParams ?? []).map((h) => ({
        name: h.name,
        in: 'header',
        required: h.required ?? true,
        description: h.description,
        schema: { type: 'string' },
      })),
    ];
    const responses: Json = {
      [String(r.status)]:
        r.status === 204 || r.response === undefined
          ? { description: 'Done. No content.' }
          : {
              description: 'Success.',
              content: { 'application/json': { schema: schemaOf(r.response, 'output') } },
            },
      '400': errorBody('Invalid input (LB_INPUT_INVALID). The message never repeats a submitted value.'),
      ...(r.public === true
        ? {
            '401': errorBody('Missing or wrong bootstrap secret.'),
            '409': errorBody('The database already has users (LB_ADMIN_CONFLICT).'),
            '429': errorBody('Too many failed attempts (Retry-After says when to retry).'),
          }
        : {
            '401': errorBody('No valid device token (LB_ADMIN_UNAUTHENTICATED).'),
            '403': errorBody('The role does not allow this (LB_ADMIN_FORBIDDEN).'),
            '404': errorBody('Unknown id (LB_NOT_FOUND).'),
            '409': errorBody('Conflict with existing data or a protected state (LB_ADMIN_CONFLICT).'),
          }),
    };
    const entry = paths[path] ?? {};
    paths[path] = entry;
    entry[r.method] = {
      operationId: r.id,
      summary: r.summary,
      description: `${r.description === undefined ? '' : `${r.description}\n\n`}Access: ${r.access}.${
        r.reauth === undefined || r.reauth === false
          ? ''
          : ` With a panel session ${r.reauth === 'conditional' ? 'some changes need' : 'this needs'} an authentication in the last 10 minutes (403 LB_ADMIN_REAUTH_REQUIRED).`
      }`,
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(r.body
        ? {
            requestBody: {
              required: r.bodyOptional !== true,
              content: { 'application/json': { schema: schemaOf(r.body, 'input') } },
            },
          }
        : {}),
      ...(r.public === true ? { security: [] } : {}),
      responses,
    };
  }
  paths['/openapi.json'] = {
    get: {
      operationId: 'getOpenApi',
      summary: 'This document',
      description: 'Access: any authenticated caller.',
      responses: {
        '200': { description: 'The OpenAPI document.' },
        '401': errorBody('No valid device token.'),
      },
    },
  };
  const sorted = Object.fromEntries(Object.entries(paths).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return {
    openapi: '3.1.0',
    info: {
      title: 'livesearch-bridge admin API',
      version: 'v1',
      description:
        'JSON management API of the team server (ADR-0014, ADR-0015). Authenticate with a device token as `Authorization: Bearer lbt_...`. Every change writes an audit row. Responses never contain a stored key or a token hash. Times are epoch milliseconds (UTC).',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    servers: [{ url: '/admin/v1' }],
    security: [{ deviceToken: [] }],
    paths: sorted,
    components: {
      securitySchemes: {
        deviceToken: { type: 'http', scheme: 'bearer', bearerFormat: 'lbt_{prefix}_{secret}' },
      },
      schemas: { Error: schemaOf(errorResponse, 'output') },
    },
  };
}
