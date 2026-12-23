// SPDX-License-Identifier: Apache-2.0
// pnpm smoke:stdio — the built CLI (apps/cli/dist) as an MCP client would run it, against the fake upstream on
// loopback. Run after `pnpm build`.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { serveFake } from '../apps/cli/test/fake-server.ts';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FakeLiveSearch } from '../packages/core/test/harness/index.ts';

const BIN = fileURLToPath(new URL('../apps/cli/dist/index.mjs', import.meta.url));
// 13 tools take about 23.6 KB (2026-12-14); the budget keeps about 25% headroom for phase 2 and 3 tools.
const TOOLS_LIST_BUDGET_BYTES = 30_000;

if (!existsSync(BIN)) {
  console.error('smoke:stdio: apps/cli/dist/index.mjs is missing. Run pnpm build first.');
  process.exit(1);
}

const upstream = await serveFake(new FakeLiveSearch());
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [BIN],
  env: {
    PATH: process.env['PATH'] ?? '',
    LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID,
    LB_API_KEY: FAKE_API_KEY,
    LB_TEST_ENDPOINT: upstream.endpoint,
  },
  stderr: 'ignore',
});
const client = new Client({ name: 'smoke', version: '0.0.0' });
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

try {
  await client.connect(transport);
  const list = await client.listTools();
  const size = JSON.stringify(list).length;
  check(list.tools.length === 13, `tools/list has 13 tools (${list.tools.length})`);
  check(size <= TOOLS_LIST_BUDGET_BYTES, `tools/list is ${size} bytes (budget ${TOOLS_LIST_BUDGET_BYTES})`);
  const calls: Array<[string, Record<string, unknown>, RegExp]> = [
    ['whoami', {}, /connection check ok/],
    ['search_products', { phrase: 'tent' }, /2 product\(s\) match/],
    ['get_facets', { category_path: 'camping' }, /facet\(s\)/],
    ['diagnose_product_visibility', { sku: 'TENT-4P', phrase: 'tent' }, /in stock/],
  ];
  for (const [name, args, expect] of calls) {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    const text = r.content.map((c) => c.text ?? '').join('\n');
    check(
      r.isError !== true && expect.test(text) && text.includes('<untrusted-data'),
      `${name} answers inside the envelope`,
    );
  }

  // Without credentials the server still lists what it offers, and a call says what to set (ADR-0024).
  const bare = new Client({ name: 'smoke-unconfigured', version: '0.0.0' });
  try {
    await bare.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [BIN],
        env: { PATH: process.env['PATH'] ?? '' },
        stderr: 'ignore',
      }),
    );
    const listed = await bare.listTools();
    check(listed.tools.length === 13, `unconfigured tools/list has 13 tools (${listed.tools.length})`);
    const r = (await bare.callTool({ name: 'whoami', arguments: {} })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    check(
      r.isError === true && /^LB_CONFIG_MISSING/.test(r.content[0]?.text ?? ''),
      'unconfigured call answers LB_CONFIG_MISSING',
    );
  } finally {
    await bare.close().catch(() => undefined);
  }
} finally {
  await client.close().catch(() => undefined);
  await upstream.close();
}
if (failures.length > 0) process.exitCode = 1;
