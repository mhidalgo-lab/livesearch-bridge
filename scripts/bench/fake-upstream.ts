// SPDX-License-Identifier: Apache-2.0
// The fake Live Search on loopback in a process of its own, so its work is not on the event loop that measures. Prints
// its address and stops when stdin closes (scripts/bench-hosts.ts).
import { serveFake } from '../../apps/cli/test/fake-server.ts';
import { FakeLiveSearch } from '../../packages/core/test/harness/index.ts';

const fake = new FakeLiveSearch();
const server = await serveFake(fake);
// The fake keeps every request for assertions; a long run must not grow it.
setInterval(() => fake.requests.splice(0), 250).unref();
console.log(server.endpoint);
process.stdin.resume();
process.stdin.once('end', () => void server.close());
