import type { Prisma } from '@prisma/client';
import { basePrisma } from '../../lib/prisma';
import type { RequestScope } from './request-context';

export async function applyDatabaseScope(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, scope: RequestScope) {
  // Transaction-local settings disappear on commit and rollback, including pooled connections.
  await tx.$queryRaw`SELECT set_config('pharmacy.tenant', ${scope.tenantId}, true),
    set_config('pharmacy.store', ${scope.storeId}, true), set_config('pharmacy.actor', ${scope.actorId}, true)`;
}

export function withScopedTransaction<T>(scope: RequestScope, action: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return basePrisma.$transaction(async tx => {
    await applyDatabaseScope(tx, scope);
    return action(tx);
  });
}
