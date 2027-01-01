// SPDX-License-Identifier: Apache-2.0
// Request and response shapes of the monitor routes (ADR-0022). The queries are exactly those of
// `check_search_queries`.
import { savedCheckSchema } from '@livesearch-bridge/core';
import { z } from 'zod';
import { rulesPatchSchema, rulesSchema } from '../monitors/rules.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const name = z
  .string()
  .trim()
  .min(1)
  .max(64)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'no control characters');
const interval = z.enum(['1h', '6h', '12h', '24h', '7d']);
const queries = z
  .array(z.unknown())
  .min(1)
  .max(20)
  .describe('The `queries` argument of check_search_queries.');
const customerGroup = z.string().max(64).describe('Customer group id or sha1 hash. Default: the scope’s.');
const webhookUrl = z.string().min(1).max(1024).describe('An https URL on a host of LB_WEBHOOK_HOSTS.');

/** Checked with the tool's own schema, so a monitor holds exactly what the tool accepts. */
export const savedCheck = savedCheckSchema;

export const monitorCreate = z.strictObject({
  workspaceId: id,
  scope: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  name,
  interval,
  queries,
  customerGroup: customerGroup.optional(),
  rules: rulesSchema.optional(),
  enabled: z.boolean().default(true),
  webhookUrl: webhookUrl.optional(),
});

export const monitorPatch = z.strictObject({
  scope: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .optional(),
  name: name.optional(),
  interval: interval.optional(),
  queries: queries.optional(),
  customerGroup: customerGroup.nullable().optional(),
  rules: rulesPatchSchema.optional().describe('Rules left out stay as they are.'),
  enabled: z.boolean().optional(),
  resetBaseline: z.boolean().optional(),
  webhookUrl: webhookUrl
    .nullable()
    .optional()
    .describe('A new URL also makes a new secret; null removes it.'),
});

export const monitorQuery = z.strictObject({ workspaceId: id.optional() });
export const monitorRunsQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(200).optional() });

const finding = z.object({ query: z.number(), rule: z.string(), sku: z.string().optional() });

export const monitorView = z.object({
  id: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  scope: z.string(),
  name: z.string(),
  interval,
  queries: z.array(z.unknown()),
  customerGroup: z.string().nullable(),
  rules: z.object({
    minResults: z.boolean(),
    expectedSkus: z.boolean(),
    countChangePercent: z.number().nullable(),
  }),
  enabled: z.boolean(),
  pausedReason: z.string().nullable(),
  pausedText: z.string().nullable(),
  webhookHost: z.string().nullable().describe('The URL and the secret are never returned.'),
  lastStatus: z.string().nullable(),
  lastRunAt: z.number().nullable(),
  nextRunAt: z.number().nullable(),
  missedRuns: z.number().describe('Runs in a row that could not check every query; a pause counts as one.'),
  regressions: z.array(finding),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const monitorList = z.object({
  items: z.array(monitorView),
  webhookHosts: z.array(z.string()).describe('`LB_WEBHOOK_HOSTS`; empty: webhooks are off.'),
});

const secret = z.string().nullable().describe('The signing secret, shown this once; null: none was made.');
export const monitorSaved = z.object({ monitor: monitorView, webhookSecret: secret });
export const monitorSecret = z.object({ webhookSecret: z.string() });

export const monitorRunView = z.object({
  id: z.string(),
  at: z.number(),
  status: z.string(),
  errorCode: z.string().nullable(),
  requests: z.number(),
  currentQueries: z.boolean(),
  queries: z.array(
    z.object({
      query: z.number(),
      status: z.string(),
      total: z.number().nullable(),
      ranks: z.array(z.number().nullable()),
    }),
  ),
  transitions: z.array(finding.extend({ state: z.string() })),
  coverage: z.enum(['lost', 'restored']).optional(),
  delivery: z.object({ status: z.string(), code: z.string(), attempts: z.number() }).nullable(),
});
export const monitorRunList = z.object({ items: z.array(monitorRunView) });
