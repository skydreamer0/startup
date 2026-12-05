import type { Prisma } from '@prisma/client';
import { basePrisma } from '../../lib/prisma';
import type { RequestScope } from './request-context';

import { applyDatabaseScope } from './database-settings';
export { applyDatabaseScope } from './database-settings';

export function withScopedTransaction<T>(scope: RequestScope, action: (tx: Prisma.TransactionClient) => Promise<T>, isolationLevel?: Prisma.TransactionIsolationLevel): Promise<T> {
  return basePrisma.$transaction(async tx => {
    await applyDatabaseScope(tx, scope);
    return action(tx);
  }, isolationLevel ? {isolationLevel} : undefined);
}
