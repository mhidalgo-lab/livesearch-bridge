// SPDX-License-Identifier: Apache-2.0
// The telemetry settings of the Node hosts (ADR-0023) and what doctor shows of them.
import { silentLogger } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FakeLiveSearch,
} from '../../../packages/core/test/harness/index.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { doctor } from '../src/doctor.ts';
import { loadServeConfig } from '../src/serve-config.ts';

const env = { LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID, LB_API_KEY: FAKE_API_KEY };
const serve = { LB_MASTER_KEY: Buffer.alloc(32, 1).toString('base64') };
const on = {
  LB_OTLP_ENDPOINT: 'https://collector.example:4318',
  LB_OTLP_HEADERS: 'authorization=zq-collector-token',
};

describe('telemetry settings', () => {
  it('are off by default on stdio and serve, also with OTEL_* set', () => {
    const ambient = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' };
    expect(loadConfig({ ...env, ...ambient })).not.toHaveProperty('otlp');
    expect(loadServeConfig({ ...serve, ...ambient }).otlp).toBeUndefined();
  });

  it('are read on stdio and serve, and a bad one fails startup', () => {
    const stdio = loadConfig({ ...env, ...on });
    expect(stdio.kind === 'ready' && stdio.otlp?.endpoint).toBe(on.LB_OTLP_ENDPOINT);
    expect(loadServeConfig({ ...serve, ...on }).otlp?.endpoint).toBe(on.LB_OTLP_ENDPOINT);
    const bad = { LB_OTLP_ENDPOINT: 'http://collector.example' };
    expect(() => loadConfig({ ...env, ...bad })).toThrow(ConfigError);
    expect(() => loadServeConfig({ ...serve, ...bad })).toThrow(ConfigError);
  });

  it('doctor names the endpoint, never a header, and sends nothing to it', async () => {
    const config = loadConfig({ ...env, ...on });
    if (config.kind !== 'ready') throw new Error('not ready');
    const fake = new FakeLiveSearch();
    const lines: string[] = [];
    await doctor(config, { fetch: fake.fetch, logger: silentLogger }, (l) => lines.push(l));
    const out = lines.join('\n');
    expect(out).toContain('Telemetry: on, sent to https://collector.example:4318 (headers set)');
    expect(out).not.toContain('zq-collector-token');
    expect(fake.requests.every((r) => !r.url.includes('collector.example'))).toBe(true);
  });
});
