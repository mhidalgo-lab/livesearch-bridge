// SPDX-License-Identifier: Apache-2.0
// What the release workflow should do now (docs/dev/releasing.md). Pure, so it is tested without the network.

/** Where a version stands. `undefined` means the check could not run: treated as not done, because every
 * release step skips what is already done, so running one again is safe and skipping one is not. */
export interface ReleaseState {
  readonly pendingChangesets: number;
  readonly version: string;
  readonly onNpm: boolean | undefined;
  readonly githubRelease: boolean | undefined;
  readonly inRegistry: boolean | undefined;
}

export type ReleaseMode = 'version' | 'publish' | 'none';

export function decide(s: ReleaseState): ReleaseMode {
  if (s.pendingChangesets > 0) return 'version';
  if (s.version === '0.0.0') return 'none';
  return s.onNpm === true && s.githubRelease === true && s.inRegistry === true ? 'none' : 'publish';
}
