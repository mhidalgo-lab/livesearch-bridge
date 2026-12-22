// SPDX-License-Identifier: Apache-2.0
// Text a write tool sends upstream. Shoppers and other editors see it, and a person approves it by reading it, so
// characters that cannot be seen or that reorder text are refused rather than cleaned.
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { uuidV4 } from '../../context.ts';
import { visible } from '../../writes/describe.ts';

export const writeText = (max: number): z.ZodString =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (t) => visible(t) === t,
      'plain text without control, invisible or direction characters or unusual spaces',
    ) as unknown as z.ZodString;

export const itemIdArg = (what: string): z.ZodString =>
  z.string().min(1).max(128).describe(`Id of the ${what}, exactly as listed.`);

/** The caller chooses the id of a new item; the service keeps it. */
export const newItemId = (ctx: ToolContext): string => uuidV4(ctx.random);
