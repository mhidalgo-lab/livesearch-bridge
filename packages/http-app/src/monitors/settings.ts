// SPDX-License-Identifier: Apache-2.0
// `LB_WEBHOOK_HOSTS` (ADR-0022): the only hosts a monitor webhook may name, fixed when the configuration loads.
import { ConfigError, type Env, list } from '../config.ts';

export const MAX_WEBHOOK_HOSTS = 20;

/** A DNS name of at least two labels whose last one starts with a letter: no wildcard, port or IP address. */
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The exact host names of `LB_WEBHOOK_HOSTS`, lower case. Empty: webhooks are off. */
export function webhookHostsFrom(env: Env): readonly string[] {
  const hosts = (list(env['LB_WEBHOOK_HOSTS']) ?? []).map((h) => h.toLowerCase());
  if (hosts.length > MAX_WEBHOOK_HOSTS)
    throw new ConfigError(`LB_WEBHOOK_HOSTS takes at most ${MAX_WEBHOOK_HOSTS} hosts.`);
  hosts.forEach((host, i) => {
    if (!HOST_RE.test(host)) {
      throw new ConfigError(
        `LB_WEBHOOK_HOSTS: entry ${i + 1} is not an exact host name such as hooks.example.com (no wildcard, scheme, port, path or IP address).`,
      );
    }
  });
  return Object.freeze([...new Set(hosts)]);
}
