import type { Prisma } from '@prisma/client';
import type { RequestScope } from './request-context';

// Returns a lazy PrismaPromise so batch and interactive transactions bind it to the same connection.
export function applyDatabaseScope(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, scope: RequestScope) {
  return tx.$queryRaw`SELECT set_config('pharmacy.tenant', ${scope.tenantId}, true),
    set_config('pharmacy.store', ${scope.storeId}, true), set_config('pharmacy.actor', ${scope.actorId}, true)`;
}
