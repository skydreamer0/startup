import { AppError } from '../../lib/errors';
import { requireRequestScope } from './request-context';

// Includes are not individually scoped by the Prisma model extension.
// Check nested rows before a projection is allowed to remove their scope.
export function catalogWire(value: unknown): unknown {
  const { tenantId, storeId } = requireRequestScope();
  return JSON.parse(JSON.stringify(value), (key: string, field: unknown) => {
    if ((key === 'tenantId' && field !== tenantId) || (key === 'storeId' && field !== storeId)) {
      throw new AppError(500, 'Catalog association does not match the request');
    }
    return field;
  });
}
