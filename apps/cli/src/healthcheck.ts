// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge healthcheck`: the container HEALTHCHECK. Asks the local `serve` listener for /healthz.
// Reads only LB_SERVE_PORT; any other LB_* setting is ignored so a bad value elsewhere cannot make a healthy server
// look unhealthy.
import type { Io } from './main.ts';

const DEFAULT_PORT = 8787;
const TIMEOUT_MS = 3000;

function portFrom(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return DEFAULT_PORT;
  if (!/^[0-9]{1,5}$/.test(value)) return undefined;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : undefined;
}

export async function healthcheck(io: Io, fetchImpl: typeof fetch = fetch): Promise<number> {
  const port = portFrom(io.env['LB_SERVE_PORT']);
  if (port === undefined) {
    io.err('healthcheck: LB_SERVE_PORT is not a valid port');
    return 1;
  }
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
    });
    await response.body?.cancel();
    if (response.status === 200) return 0;
    io.err(`healthcheck: /healthz answered ${response.status}`);
    return 1;
  } catch {
    io.err(`healthcheck: no answer from 127.0.0.1:${port} within ${TIMEOUT_MS / 1000} s`);
    return 1;
  }
}
