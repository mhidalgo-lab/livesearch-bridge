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
  /**
   * Changes to what the package ships (runtime dependencies, bundled ones, the container base image) since the tag of
   * `version`, for a version that is fully released. Undefined when not checked or the check could not run.
   */
  readonly shippedChanges?: number | undefined;
}

export type ReleaseMode = 'version' | 'publish' | 'none';

export function decide(s: ReleaseState): ReleaseMode {
  if (s.pendingChangesets > 0) return 'version';
  if (s.version === '0.0.0') return 'none';
  if (s.onNpm !== true || s.githubRelease !== true || s.inRegistry !== true) return 'publish';
  // Renovate's pull requests carry no changeset: a shipped dependency update still needs a version PR.
  return (s.shippedChanges ?? 0) > 0 ? 'version' : 'none';
}
