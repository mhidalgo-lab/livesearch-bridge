// SPDX-License-Identifier: Apache-2.0
// GitHub Actions hygiene: every `uses:` is pinned by a full commit SHA, every workflow declares `permissions:`, and
// none uses `pull_request_target`. Every check that .github/rulesets/*.json requires belongs to a job that runs on
// every pull request: one that never reports would block all of them.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { ROOT } from './files.ts';

const dir = join(ROOT, '.github', 'workflows');
let failures = 0;

interface Job {
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly strategy?: { readonly matrix?: Readonly<Record<string, readonly unknown[]>> };
}
interface Workflow {
  readonly on?: unknown;
  readonly jobs?: Readonly<Record<string, Job>>;
}
/** Names of the checks that report on every pull request. */
const always = new Set<string>();
/**
 * The jobs the shared release build reports, as seen on pull requests: they live in another repository, so a rename there
 * has to be repeated here and in the ruleset when the pin moves (docs/dev/releasing.md).
 */
const CALLED_JOBS = ['Package', 'Image (amd64 + arm64)'];

function collect(workflow: Workflow): void {
  const on = workflow.on;
  if (typeof on !== 'object' || on === null || !('pull_request' in on)) return;
  // Any filter (paths, branches, types) can leave a pull request without a report.
  if (on.pull_request !== null) return;
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    if (job.if !== undefined && job.if !== "github.event_name == 'pull_request'") continue;
    let names = [job.name ?? id];
    for (const [key, values] of Object.entries(job.strategy?.matrix ?? {}))
      names = names.flatMap((n) => values.map((v) => n.replaceAll(`\${{ matrix.${key} }}`, String(v))));
    if (job.uses !== undefined) {
      for (const n of names) for (const called of CALLED_JOBS) always.add(`${n} / ${called}`);
    } else for (const n of names) always.add(n);
  }
}

const fail = (msg: string) => {
  console.error(msg);
  failures++;
};
if (existsSync(dir)) {
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const text = readFileSync(join(dir, name), 'utf8');
    collect(parse(text) as Workflow);
    if (!/^permissions:/m.test(text)) fail(`${name}: no top-level permissions block`);
    if (/pull_request_target/.test(text)) fail(`${name}: pull_request_target is not allowed`);
    for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) {
      const ref = m[1] ?? '';
      if (ref.startsWith('./')) continue;
      if (!/@[0-9a-f]{40}$/.test(ref)) fail(`${name}: "${ref}" is not pinned by a full commit SHA`);
    }
  }
}
interface Ruleset {
  readonly rules: readonly {
    readonly type: string;
    readonly parameters?: { readonly required_status_checks?: readonly { readonly context: string }[] };
  }[];
}
const rulesets = join(ROOT, '.github', 'rulesets');
for (const file of readdirSync(rulesets)) {
  const ruleset = JSON.parse(readFileSync(join(rulesets, file), 'utf8')) as Ruleset;
  for (const { context } of ruleset.rules.flatMap((r) => r.parameters?.required_status_checks ?? []))
    if (!always.has(context)) fail(`rulesets/${file}: no job reports "${context}" on every pull request`);
}
process.exitCode = failures === 0 ? 0 : 1;
