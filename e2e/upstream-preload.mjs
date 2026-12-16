// SPDX-License-Identifier: Apache-2.0
// Loaded into the throwaway `serve` process (`node --import`) when E2E_UPSTREAM_ORIGIN is set. The admin API's key and scope
// checks (credential check, "Test scope", a personal scope's check) send their one search to the real Live Search host
// and ignore LB_TEST_ENDPOINT (only MCP tool calls honour it). So the E2E sends every request aimed at an Adobe host to
// the fake Live Search on loopback instead, keeping the path (a Commerce Optimizer path names the tenant). The server's
// own outbound allow-list has already approved the real URL by then; nothing real is ever contacted.
const origin = process.env['E2E_UPSTREAM_ORIGIN'];
if (origin) {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    if (/(^|\.)adobe\.(io|com)$/.test(url.hostname)) return real(`${origin}${url.pathname}`, init);
    return real(input, init);
  };
}
