// SPDX-License-Identifier: Apache-2.0
// Input rules shared with callers outside the HTTP API (the CLI's `admin init`): the same schemas as the API, so a
// name or an email that the API would refuse is refused there too.
import * as S from './schemas.ts';

export interface OwnerInput {
  readonly name: string;
  readonly email: string | null;
  readonly workspace: string;
}

/** Validates the first owner's name and email and the first workspace's name like the admin API does. */
export function parseOwnerInput(input: {
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly workspace?: string | undefined;
}): { readonly ok: true; readonly value: OwnerInput } | { readonly ok: false; readonly message: string } {
  const user = S.userCreate.safeParse({
    name: input.name ?? 'Owner',
    ...(input.email === undefined || input.email.trim() === '' ? {} : { email: input.email }),
    role: 'owner',
  });
  if (!user.success) {
    const issue = user.error.issues[0];
    return {
      ok: false,
      message: `--${String(issue?.path[0] ?? 'name')} ${issue?.message ?? 'is not valid'}.`,
    };
  }
  const workspace = S.slugName.safeParse(input.workspace ?? 'default');
  if (!workspace.success) {
    return {
      ok: false,
      message: '--workspace must be lowercase letters, digits, - or _, starting with a letter (32 at most).',
    };
  }
  return {
    ok: true,
    value: { name: user.data.name, email: user.data.email ?? null, workspace: workspace.data },
  };
}
