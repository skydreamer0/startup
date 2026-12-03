import type { Prisma } from '@prisma/client';
import { tenantContext, requireTenantId } from './tenant.context';
import { applyDatabaseScope } from '../platform/access/scoped-db';

/** Historical tenant jobs run against the migrated primary store. HTTP obtains
 * store membership and actor exclusively from the authenticated server context. */
export function postingScope() {
  const tenantId = requireTenantId();
  const context = tenantContext.getStore();
  return { tenantId, storeId: context?.storeId ?? tenantId, actorId: context?.actorId ?? null };
}

export async function applyPostingScope(tx: Pick<Prisma.TransactionClient, '$queryRaw'>) {
  const scope = postingScope();
  if (scope.actorId) await applyDatabaseScope(tx, { ...scope, actorId: scope.actorId });
  return scope;
}
