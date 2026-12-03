import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';
import type { RequestScope } from './request-context';

export async function currentAccess(tx: Prisma.TransactionClient, scope: RequestScope) {
  const { tenantId, storeId, actorId } = scope;
  const [member, store, user] = await Promise.all([
    tx.storeMembership.findFirst({ where: { tenantId, storeId, userId: actorId, revokedAt: null }, select: { id: true } }),
    tx.store.findFirst({ where: { id: storeId, tenantId, archivedAt: null }, select: { id: true } }),
    tx.user.findFirst({ where: { id: actorId, tenantId, status: 'active', deletedAt: null }, select: {
      id: true, email: true, tenant: { select: { plan: true } },
      userRoles: { where: { tenantId, role: { tenantId, deletedAt: null } }, select: {
        role: { select: { rolePermissions: { select: { permission: { select: { action: true, resource: true } } } } } },
      } },
    } }),
  ]);
  if (!member || !store || !user) throw new AppError(403, 'Store access denied');
  const permissions = [...new Set(user.userRoles.flatMap(({ role }) =>
    role.rolePermissions.map(({ permission }) => `${permission.action}:${permission.resource}`)))];
  return { email: user.email, plan: user.tenant.plan, permissions };
}

export async function requireCapability(tx: Prisma.TransactionClient, scope: RequestScope, permission: string) {
  // In a request, the signed token can narrow live DB grants. Re-reading roles
  // in the posting transaction must not restore a grant that HTTP suppressed.
  // Workers have no HTTP ceiling; their current identity/grants are still checked.
  const request = tenantContext.getStore();
  if (request?.requestPermissions !== undefined &&
      (request.tenantId !== scope.tenantId || request.storeId !== scope.storeId ||
       request.actorId !== scope.actorId || !request.requestPermissions.includes(permission))) {
    throw new AppError(403, 'Permission denied');
  }
  const access = await currentAccess(tx, scope);
  if (!access.permissions.includes(permission)) throw new AppError(403, 'Permission denied');
}
