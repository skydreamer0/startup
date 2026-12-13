import type { RequestScope } from './request-context';
import { withScopedTransaction } from './scoped-db';
import { assertDatabaseWriteOpen } from '../recovery/runtime-hold';

// The host records only an explicitly disabled, validated installation at the
// current store. No request fields, settings, stock rows or client hints.
export async function recordDisabledRead(scope: RequestScope, compiledId: string) {
  await withScopedTransaction(scope, async tx => {
    await assertDatabaseWriteOpen(tx);
    await tx.auditLog.create({ data: {
      tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId,
      action: 'MODULE_READ_DENIED', resourceType: 'extensions', resourceId: compiledId, reason: 'DISABLED',
    }, select: { id: true } });
  });
}
