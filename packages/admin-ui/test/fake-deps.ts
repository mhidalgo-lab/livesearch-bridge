// SPDX-License-Identifier: Apache-2.0
import type { Context } from 'hono';
import type { AdminUiDeps, ApiMethod, ApiResult, PanelContext, PanelRole } from '../src/types.ts';

export const HOSTILE = `<script>alert(1)</script>"'><img src=x onerror=alert(2)>&amp;`;

export function panelFor(role: PanelRole, over: Partial<PanelContext['viewer']> = {}): PanelContext {
  return {
    viewer: { id: 'u_1', name: `Ana ${HOSTILE}`, email: 'ana@example.test', role, ...over },
    sessionId: 'sess_1',
    csrfToken: 'csrf-token-1',
    authAt: Date.UTC(2026, 0, 2, 3, 4),
    recentAuth: true,
    requestId: 'req_1',
  };
}

export interface FakeCall {
  readonly method: ApiMethod;
  readonly path: string;
  readonly body: unknown;
}

export interface Fake {
  readonly deps: AdminUiDeps;
  readonly calls: FakeCall[];
  /** The panel context of the next requests (undefined: signed out). */
  panel: PanelContext | undefined;
  /** The answer of the next API calls. */
  answer: ApiResult;
}

export function fakeDeps(role: PanelRole | null = 'owner', publicUrl = 'https://bridge.example.test'): Fake {
  const calls: FakeCall[] = [];
  const fake: Fake = {
    calls,
    panel: role === null ? undefined : panelFor(role),
    answer: { status: 200, body: {} },
    deps: {
      panel: (_c: Context) => fake.panel,
      api: async (_c, method, path, body) => {
        calls.push({ method, path, body });
        return fake.answer;
      },
      publicUrl,
      version: '0.0.0-test',
      now: () => Date.UTC(2026, 0, 2),
    },
  };
  return fake;
}
