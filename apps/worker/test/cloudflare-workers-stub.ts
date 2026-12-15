// SPDX-License-Identifier: Apache-2.0
// Node stand-in for the `cloudflare:workers` module, so the Durable Object class can be unit-tested (aliased in
// vitest.config.ts). The real module is only ever used inside workerd.
export class DurableObject {
  protected ctx: unknown;
  protected env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}
