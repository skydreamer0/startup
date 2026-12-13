import { createHash } from 'node:crypto';
import { isRoleSetTag, roleSetInput, roleSetTag } from '../../kernel/v1/role-set.generated';
import { AppError } from '../../lib/errors';
import type { Prisma } from '@prisma/client';
import { requireRequestScope, type RequestScope } from '../../platform/access/request-context';
import { assertDatabaseWriteOpen } from '../../platform/recovery/runtime-hold';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { requireCapability } from '../../platform/access/capabilities';
import { prisma } from '../../lib/prisma';
import { ServiceError } from '../users/users.service';
import { requireTenantId } from '../../lib/tenant.context';
import type { CreateRoleInput, UpdateRolePermissionsInput } from './roles.schema';

type DenialStage = 'ENTRY' | 'CHECK' | 'AFTER_LOCK';

async function recordDenial(tx: Prisma.TransactionClient, scope: RequestScope, reason: DenialStage) {
    // The supplied role ID, permissions and version header have not been authorized.
    await assertDatabaseWriteOpen(tx);
    await tx.auditLog.create({ data: {
        tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId,
        action: 'ROLE_PERMISSIONS_DENIED', resourceType: 'roles', resourceId: 'permissions', reason,
    } });
}

export async function auditRoleReplacementDenied() {
    const scope = requireRequestScope();
    await withScopedTransaction(scope, tx => recordDenial(tx, scope, 'ENTRY'));
}

// Both checks precede every change to the permission set. A denial must commit
// before it is reported to the caller. Database and hold errors still abort.
async function replacementDenial(tx: Prisma.TransactionClient, scope: RequestScope, reason: 'CHECK' | 'AFTER_LOCK') {
    try {
        await requireCapability(tx, scope, 'update:roles');
    } catch (error) {
        if (!(error instanceof AppError && error.statusCode === 403)) throw error;
        await recordDenial(tx, scope, reason);
        return error;
    }
}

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
    async updatePermissions(roleId: string, data: UpdateRolePermissionsInput, ifMatch?: string) {
        const scope = requireRequestScope();
        const outcome = await withScopedTransaction(scope, async tx => {
            const initialDenial = await replacementDenial(tx, scope, 'CHECK');
            if (initialDenial) return initialDenial;
            const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM roles
                WHERE id=${roleId} AND tenant_id=${scope.tenantId} AND deleted_at IS NULL FOR UPDATE`;
            if (!rows.length) throw new ServiceError('Role not found', 404);
            // The role lock may have waited for another editor. Re-read the
            // current grant before replacing the set or recording a success.
            const afterWait = await replacementDenial(tx, scope, 'AFTER_LOCK');
            if (afterWait) return afterWait;
            if (ifMatch !== undefined && !isRoleSetTag(ifMatch)) {
                throw new AppError(400, 'Invalid role permission version', 'INVALID_ROLE_SET_VERSION');
            }
            const old = await tx.rolePermission.findMany({ where: { roleId }, select: { permissionId: true } });
            if (ifMatch !== undefined) {
                // A waiting writer must compare against the set after the lock.
                // The legacy headerless PUT retains its original semantics.
                const original = roleSetInput(roleId, old.map(row => row.permissionId));
                const current = roleSetTag(createHash('sha256').update(original, 'utf8').digest('hex'));
                if (ifMatch !== current) {
                    throw new AppError(412, 'Read the current role permissions before editing', 'ROLE_SET_CHANGED');
                }
            }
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
        if (outcome instanceof AppError) throw outcome;
        return outcome;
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
