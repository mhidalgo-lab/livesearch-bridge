// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge doctor`: read-only. Loads the configuration, prints what each scope points at (never the key),
// and sends one minimal search per scope.
import { CORE_TOOLS, isLbError, type Logger } from '@livesearch-bridge/core';
import type { ServerConfig } from './config.ts';
import { contextFactory, type Services } from './stdio.ts';

export async function doctor(
  config: ServerConfig,
  services: Services,
  out: (line: string) => void,
): Promise<number> {
  const whoami = CORE_TOOLS.find((t) => t.name === 'whoami');
  if (whoami === undefined) throw new Error('whoami is not registered');
  const contextFor = contextFactory(config, { ...services, logger: services.logger as Logger });
  let failures = 0;
  out(
    `Configuration source: ${config.source}. Scopes: ${config.scopes.map((s) => s.name).join(', ')} (default ${config.defaultScope}).`,
  );
  for (const scope of config.scopes) {
    // Presence and gateway only: never a key, not even a hint.
    const gateway = scope.api === 'optimizer' ? undefined : scope.admin?.gateway;
    out(
      `[${scope.name}] admin credential: ${gateway === undefined ? 'not set' : `set (${gateway} gateway)`}`,
    );
    const ctx = { ...contextFor(), grantedTools: [] };
    try {
      const result = await whoami.handler({ scope: scope.name, probe: true } as never, ctx);
      const check = (result.structured as { check?: { status?: string; code?: string } } | undefined)?.check;
      out(
        `\n[${scope.name}] connection check: ${check?.status ?? 'unknown'}${check?.code ? ` (${check.code})` : ''}`,
      );
      out(result.text);
      if (check?.status !== 'ok') failures++;
    } catch (error) {
      failures++;
      out(
        `\n[${scope.name}] failed: ${isLbError(error) ? `${error.code}: ${error.message}` : 'internal error'}`,
      );
    }
  }
  return failures === 0 ? 0 : 1;
}
