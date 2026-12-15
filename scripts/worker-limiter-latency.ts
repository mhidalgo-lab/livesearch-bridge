// SPDX-License-Identifier: Apache-2.0
// Measures what the rate limiter adds to a request on a DEPLOYED Worker (P4-04, run by P4-10 on staging). Run it once
// per limiter mode (redeploy with LB_RATE_LIMITER=binding, then =durable-object) and compare the printed numbers:
//
//   LB_TOKEN=<an mcp device token> node scripts/worker-limiter-latency.ts \
//     --url https://<worker>.<subdomain>.workers.dev --label binding [--workspace default] [--samples 60] [--interval-ms 800]
//
// Each round times GET /healthz (no limiter, the baseline for the network) and `tools/list` on /mcp/<workspace> (one
// token + user bucket check). The difference of the two medians includes authentication and D1, so it is not the
// limiter's cost: compare the tools/list figures of the two modes. Responses with status 429 are
// counted and left out of the timings. The token is read from the environment, never from an argument, and never
// printed. Keep samples x (60 / interval) under the token limit (120 per minute by default).
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    label: { type: 'string', default: 'unlabelled' },
    workspace: { type: 'string', default: 'default' },
    samples: { type: 'string', default: '60' },
    'interval-ms': { type: 'string', default: '800' },
  },
});
const base = values.url?.replace(/\/+$/, '');
const token = process.env['LB_TOKEN'];
const samples = Number(values.samples);
const intervalMs = Number(values['interval-ms']);
if (base === undefined || !/^https:\/\//.test(base) || token === undefined || token === '') {
  console.error(
    'usage: LB_TOKEN=<token> node scripts/worker-limiter-latency.ts --url https://<worker> [--label <mode>]',
  );
  process.exit(2);
}
if (!Number.isInteger(samples) || samples < 5 || !(intervalMs >= 0)) {
  console.error('--samples must be an integer of at least 5 and --interval-ms a number of 0 or more.');
  process.exit(2);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const percentile = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? Number.NaN;

async function time(make: () => Promise<Response>): Promise<{ ms: number; status: number }> {
  const start = performance.now();
  const res = await make();
  await res.arrayBuffer();
  return { ms: performance.now() - start, status: res.status };
}

const health = () => fetch(`${base}/healthz`);
const mcp = () =>
  fetch(`${base}/mcp/${encodeURIComponent(values.workspace ?? 'default')}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

// One unmeasured round warms the isolate (boot, D1 migration check) and, for the Durable Object, the object itself.
await time(health);
await time(mcp);

const baseline: number[] = [];
const limited: number[] = [];
const statuses = new Map<number, number>();
for (let i = 0; i < samples; i++) {
  const h = await time(health);
  const m = await time(mcp);
  statuses.set(m.status, (statuses.get(m.status) ?? 0) + 1);
  if (h.status === 200) baseline.push(h.ms);
  if (m.status === 200) limited.push(m.ms);
  await sleep(intervalMs);
}

const summary = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return { n: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95) };
};
const b = summary(baseline);
const l = summary(limited);
const fixed = (n: number) => n.toFixed(1);
console.log(
  `limiter mode: ${values.label}   samples: ${samples}   mcp statuses: ${JSON.stringify(Object.fromEntries(statuses))}`,
);
console.log(`/healthz (no limiter)   p50 ${fixed(b.p50)} ms   p95 ${fixed(b.p95)} ms   n=${b.n}`);
console.log(`tools/list (limited)    p50 ${fixed(l.p50)} ms   p95 ${fixed(l.p95)} ms   n=${l.n}`);
console.log(
  `difference (incl. auth and D1; compare modes, not this)  p50 ${fixed(l.p50 - b.p50)} ms   p95 ${fixed(l.p95 - b.p95)} ms`,
);
if ((statuses.get(401) ?? 0) > 0)
  console.error('Some requests were refused with 401: check LB_TOKEN (an mcp token).');
if ((statuses.get(429) ?? 0) > 0)
  console.error('Some requests were refused with 429: raise --interval-ms or lower --samples.');
