import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';
import { effectivePermissions } from '../../platform/access/capabilities';
import { requireRequestScope } from '../../platform/access/request-context';

type BatchActor = { userId: string; permissions: string[] };

// Capture the request identity and its upper bound once. Check the live store,
// membership, user and both grants together on the caller's transaction.
export function batchWriter(actor: BatchActor | undefined, operation: 'create:products' | 'update:products', release: boolean) {
  const context = tenantContext.getStore();
  // Historical tenant-only jobs have no request identity. A partial request
  // scope must never fall through to this path.
  const legacy = context?.tenantId && context.actorId === undefined &&
    context.storeId === undefined && context.requestPermissions === undefined;
  const scope = legacy ? undefined : requireRequestScope();
  if (scope && (!actor || scope.actorId !== actor.userId || !actor.permissions.includes(operation) ||
      (release && !actor.permissions.includes('release:product_batches')))) {
    throw new AppError(403, 'Permission denied');
  }
  return async (tx: Parameters<typeof effectivePermissions>[0]) => {
    if (!scope) return;
    const grants = await effectivePermissions(tx, scope, operation);
    if (release && !grants.includes('release:product_batches')) throw new AppError(403, 'Permission denied');
  };
}
