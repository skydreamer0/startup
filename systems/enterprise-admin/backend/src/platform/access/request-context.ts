import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';

export interface RequestScope {
  tenantId: string;
  storeId: string;
  actorId: string;
}

export function requireRequestScope(): RequestScope {
  const context = tenantContext.getStore();
  if (!context?.tenantId || !context.storeId || !context.actorId) {
    throw new AppError(401, 'Authenticated store membership required');
  }
  return { tenantId: context.tenantId, storeId: context.storeId, actorId: context.actorId };
}
