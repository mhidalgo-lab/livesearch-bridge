// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge doctor`: read-only. Loads the configuration, prints what each scope points at (never the key),
// and sends one minimal search per scope.
import { CORE_TOOLS, isLbError, type Logger } from '@livesearch-bridge/core';
import { type ServerConfig, writeSwitches } from './config.ts';
import { contextFactory, type Services } from './stdio.ts';
import { inspectStore } from './writes.ts';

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
  const switches = writeSwitches(config);
  const allowing = config.scopes.flatMap((s) =>
    s.api !== 'optimizer' && s.admin?.writes === true ? [s.name] : [],
  );
  const onOff = (v: boolean) => (v ? 'on' : 'off');
  out(
    `Writes: ${switches.missing.length === 0 ? 'on' : 'off'}. writes group ${onOff(switches.group)}, LB_WRITES ${onOff(switches.enabled)}, scopes that allow writes: ${allowing.join(', ') || 'none'}.`,
  );
  if ((switches.group || switches.enabled || switches.scope) && switches.missing.length > 0)
    out(`Writes need: ${switches.missing.join('; ')}.`);
  if (config.writes?.enabled === true) {
    const { dbPath, perHour } = config.writes;
    const state = inspectStore(dbPath);
    const mode = (m: number | undefined) => (m === undefined ? 'none' : m.toString(8).padStart(4, '0'));
    out(
      `Change store: ${dbPath} (${state.exists ? `file mode ${mode(state.fileMode)}, directory ${mode(state.dirMode)}` : 'not created yet'}). Limit: ${perHour} writes per hour.`,
    );
    if (state.problem !== undefined) {
      out(`Change store refused: ${state.problem}.`);
      failures++;
    }
  }
  // The endpoint is the operator's own setting and holds no credentials; header values are never shown.
  if (config.otlp !== undefined) {
    out(
      `Telemetry: on, sent to ${config.otlp.endpoint} (${config.otlp.headers === undefined ? 'no headers' : 'headers set'}). doctor itself sends none.`,
    );
  }
  for (const scope of config.scopes) {
    // Presence and gateway only: never a key, not even a hint.
    const gateway = scope.api === 'optimizer' ? undefined : scope.admin?.gateway;
    out(
      `[${scope.name}] admin credential: ${gateway === undefined ? 'not set' : `set (${gateway} gateway${allowing.includes(scope.name) ? ', writes allowed' : ''})`}`,
    );
    for (const k of config.keySources ?? []) {
      if (k.scope === scope.name) out(`[${scope.name}] ${k.key} from: ${k.source}`);
    }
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
