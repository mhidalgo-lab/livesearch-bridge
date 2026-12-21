// SPDX-License-Identifier: Apache-2.0
// When a composite tool may read admin data (ADR-0020, P7-10): the caller holds the admin tool it would read through
// (`grantedTools`, the same rule every composite follows) and the scope has an admin credential. Anything less and the
// tool behaves exactly as it did before the admin tier existed, and sends no admin request.
import type { ToolContext } from '../../context.ts';
import type { StoreScope } from '../../livesearch/scope.ts';

export function adminReadAllowed(ctx: ToolContext, scope: StoreScope, viaTool: string): boolean {
  return scope.api !== 'optimizer' && scope.admin !== undefined && ctx.grantedTools.includes(viaTool);
}
