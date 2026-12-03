import type { PrismaClient } from '@prisma/client';

// Only used by disposable fixtures. JWT attenuation still takes effect against
// these persisted grants; the primary membership is provisioned by migration.
export async function grantFixtureRole(db: PrismaClient, tenantId: string, userId: string, grants: readonly string[]) {
  const permissions = grants.map(grant => {
    const [action, resource] = grant.split(':');
    return { id: `qa-live-permission-${grant}`, action, resource };
  });
  await db.$transaction(async tx => {
    await tx.permission.createMany({ data: permissions, skipDuplicates: true });
    const rows = await tx.permission.findMany({
      where: { OR: permissions.map(({ action, resource }) => ({ action, resource })) },
      select: { id: true },
    });
    const role = await tx.role.create({ data: {
      id: `qa-live-role-${userId}`, tenantId, name: `Test actor ${userId}`,
      rolePermissions: { create: rows.map(row => ({ permissionId: row.id })) },
    } });
    await tx.userRole.create({ data: { tenantId, userId, roleId: role.id } });
  });
}

export async function clearFixtureRoles(db: PrismaClient, tenantIds: string[]) {
  await db.$transaction(async tx => {
    const where = { tenantId: { in: tenantIds }, id: { startsWith: 'qa-live-role-' } };
    const rows = await tx.rolePermission.findMany({ where: { role: where }, select: { permissionId: true } });
    await tx.role.deleteMany({ where });
    await tx.permission.deleteMany({ where: {
      AND: [{ id: { in: rows.map(row => row.permissionId) } }, { id: { startsWith: 'qa-live-permission-' } }],
      rolePermissions: { none: {} },
    } });
  });
}
