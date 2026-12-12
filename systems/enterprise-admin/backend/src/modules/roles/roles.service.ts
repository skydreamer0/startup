import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { requireCapability } from '../../platform/access/capabilities';
import { prisma } from '../../lib/prisma';
import { ServiceError } from '../users/users.service';
import { requireTenantId } from '../../lib/tenant.context';
import type { CreateRoleInput, UpdateRolePermissionsInput } from './roles.schema';

export class RolesService {
    /**
     * List all roles with their permissions.
     */
    async list() {
        const roles = await prisma.role.findMany({
            where: { deletedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            include: {
                rolePermissions: {
                    include: { permission: true },
                },
            },
        });

        return roles.map((role) => ({
            id: role.id,
            name: role.name,
            description: role.description,
            isSystem: role.isSystem,
            permissions: role.rolePermissions.map((rp) => ({
                id: rp.permission.id,
                action: rp.permission.action,
                resource: rp.permission.resource,
            })),
            createdAt: role.createdAt,
        }));
    }

    /**
     * Create a new custom role.
     */
    async create(data: CreateRoleInput) {
        const tenantId = requireTenantId();
        const existing = await prisma.role.findUnique({
            where: { name_tenantId: { name: data.name, tenantId } },
        });
        if (existing) {
            throw new ServiceError('Role name already exists', 409);
        }

        const role = await prisma.role.create({
            data: {
                name: data.name,
                description: data.description,
                isSystem: false,
                tenantId,
                ...(data.permissionIds && {
                    rolePermissions: {
                        create: data.permissionIds.map((permissionId: string) => ({ permissionId })),
                    },
                }),
            },
            include: {
                rolePermissions: { include: { permission: true } },
            },
        });

        return {
            id: role.id,
            name: role.name,
            description: role.description,
            permissions: role.rolePermissions.map((rp) => ({
                action: rp.permission.action,
                resource: rp.permission.resource,
            })),
        };
    }

    /**
     * Update (replace) permissions for a role.
     */
    async updatePermissions(roleId: string, data: UpdateRolePermissionsInput) {
        const scope = requireRequestScope();
        return withScopedTransaction(scope, async tx => {
            await requireCapability(tx, scope, 'update:roles');
            const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM roles
                WHERE id=${roleId} AND tenant_id=${scope.tenantId} AND deleted_at IS NULL FOR UPDATE`;
            if (!rows.length) throw new ServiceError('Role not found', 404);
            // The role lock may have waited for another editor. Re-read the
            // current grant before replacing the set or recording a success.
            await requireCapability(tx, scope, 'update:roles');
            const old = await tx.rolePermission.findMany({ where: { roleId }, select: { permissionId: true } });
            await tx.rolePermission.deleteMany({ where: { roleId } });
            await tx.rolePermission.createMany({ data: data.permissionIds.map(permissionId => ({ roleId, permissionId })) });
            await tx.auditLog.create({ data: {
                tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId,
                action: 'UPDATE_ROLE_PERMISSIONS', resourceType: 'roles', resourceId: roleId, reason: 'Role permission replacement',
                oldValue: JSON.stringify(old.map(row => row.permissionId).sort()), newValue: JSON.stringify([...data.permissionIds].sort()),
            } });
            const role = await tx.role.findUniqueOrThrow({ where: { id: roleId, tenantId: scope.tenantId },
                include: { rolePermissions: { include: { permission: true } } },
            });
            return { id: role.id, name: role.name, description: role.description,
                permissions: role.rolePermissions.map(({ permission }) => ({ id: permission.id, action: permission.action, resource: permission.resource })),
            };
        });
    }

    /**
     * List all system permissions.
     */
    async listPermissions() {
        return prisma.permission.findMany({
            orderBy: [{ resource: 'asc' }, { action: 'asc' }],
            select: { id: true, action: true, resource: true, description: true, createdAt: true, updatedAt: true },
        });
    }

}
