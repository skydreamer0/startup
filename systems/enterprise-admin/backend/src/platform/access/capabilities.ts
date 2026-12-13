import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';
import type { RequestScope } from './request-context';

function accessQueries({tenantId, storeId, actorId}: RequestScope) {
  return {
    membership: { where: { tenantId, storeId, userId: actorId, revokedAt: null }, select: { id: true } },
    store: { where: { id: storeId, tenantId, archivedAt: null }, select: { id: true } },
    user: { where: { id: actorId, tenantId, status: 'active', deletedAt: null }, select: {
      id: true, email: true, tenant: { select: { plan: true } },
      userRoles: { where: { tenantId, role: { tenantId, deletedAt: null } }, select: {
        role: { select: { rolePermissions: { select: { permission: { select: { action: true, resource: true } } } } } },
      } },
    } },
  } as const;
}

type Queries = ReturnType<typeof accessQueries>;
type Lookup<Args, Row> = {findFirst(args: Args): PromiseLike<Row | null>};
type AccessReader = {
  storeMembership: Lookup<Queries['membership'], {id: string}>;
  store: Lookup<Queries['store'], {id: string}>;
  user: Lookup<Queries['user'], Prisma.UserGetPayload<Queries['user']>>;
};

export async function currentAccess(tx: AccessReader, scope: RequestScope) {
  const query = accessQueries(scope);
  const [member, store, user] = await Promise.all([
    tx.storeMembership.findFirst(query.membership), tx.store.findFirst(query.store), tx.user.findFirst(query.user),
  ]);
  if (!member || !store || !user) throw new AppError(403, 'Store access denied');
  const permissions = [...new Set(user.userRoles.flatMap(({ role }) =>
    role.rolePermissions.map(({ permission }) => `${permission.action}:${permission.resource}`)))];
  return { email: user.email, plan: user.tenant.plan, permissions };
}

export async function requireCapability(tx: AccessReader, scope: RequestScope, permission: string) {
  await effectivePermissions(tx, scope, permission);
}

// Optional disclosure grants must come from the same live check as the
// required grant and must also respect the original request's permission set.
export async function effectivePermissions(tx: AccessReader, scope: RequestScope, permission: string) {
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
  const ceiling = request?.requestPermissions;
  return ceiling === undefined ? access.permissions : access.permissions.filter(grant => ceiling.includes(grant));
}
