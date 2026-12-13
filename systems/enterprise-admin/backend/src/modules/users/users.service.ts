import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { hashPassword } from '../../lib/password';
import { requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import type { CreateUserInput, UpdateUserInput, ListUsersQuery } from './users.schema';

function writerScope(actorId: string) {
    const scope = requireRequestScope();
    if (actorId !== scope.actorId) throw new AppError(403, 'Permission denied');
    return scope;
}

function invalidRoles() {
    // Missing, inactive and foreign role IDs have the same public result.
    return new AppError(400, 'Invalid role selection', 'INVALID_USER_ROLES');
}

async function lockRoles(tx: Prisma.TransactionClient, tenantId: string, ids: string[] | undefined) {
    if (!ids?.length) return ids;
    const requested = [...ids].sort();
    if (new Set(requested).size !== requested.length) throw invalidRoles();
    const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM roles WHERE tenant_id=${tenantId} AND deleted_at IS NULL
        AND id IN (${Prisma.join(requested)}) ORDER BY id FOR SHARE`;
    if (rows.length !== requested.length) throw invalidRoles();
    return requested;
}

async function lockTarget(tx: Prisma.TransactionClient, tenantId: string, id: string) {
    // Serialize even a roles-only edit. An empty Prisma profile update need
    // not issue an UPDATE, so it cannot protect the old assignment snapshot.
    const [row] = await tx.$queryRaw<{ email: string; fullName: string; status: string }[]>`
        SELECT email, full_name AS "fullName", status FROM users
        WHERE tenant_id=${tenantId} AND id=${id} AND deleted_at IS NULL FOR NO KEY UPDATE`;
    if (!row) throw new ServiceError('User not found', 404);
    return row;
}

async function assignRoles(tx: Prisma.TransactionClient, tenantId: string, userId: string, ids: string[]) {
    if (!ids.length) return;
    const added = await tx.userRole.createMany({ data: ids.map(roleId => ({ tenantId, userId, roleId })) });
    if (added.count !== ids.length) throw invalidRoles();
}

export class UsersService {
    /**
     * List users with pagination, search, and status filtering.
     * Excludes soft-deleted users by default.
     */
    async list(query: ListUsersQuery) {
        const { page, limit, search, status } = query;
        const skip = (page - 1) * limit;

        const where = {
            deletedAt: null,
            ...(status && { status }),
            ...(search && {
                OR: [
                    { email: { contains: search } },
                    { fullName: { contains: search } },
                ],
            }),
        };

        const [users, total] = await Promise.all([
            prisma.user.findMany({
                where,
                skip,
                take: limit,
                orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
                select: {
                    id: true,
                    email: true,
                    fullName: true,
                    status: true,
                    lastLoginAt: true,
                    createdAt: true,
                    userRoles: {
                        where: { role: { deletedAt: null } },
                        include: {
                            role: { select: { id: true, name: true } },
                        },
                    },
                },
            }),
            prisma.user.count({ where }),
        ]);

        return {
            users: users.map((u) => ({
                ...u,
                roles: u.userRoles.map((ur) => ur.role),
                userRoles: undefined,
            })),
            meta: { page, limit, total },
        };
    }

    /**
     * Get a single user by ID.
     */
    async getById(id: string) {
        const user = await prisma.user.findUnique({
            where: { id, deletedAt: null },
            select: {
                id: true,
                email: true,
                fullName: true,
                status: true,
                lastLoginAt: true,
                createdAt: true,
                updatedAt: true,
                userRoles: {
                    where: { role: { deletedAt: null } },
                    include: {
                        role: {
                            include: {
                                rolePermissions: {
                                    include: { permission: true },
                                },
                            },
                        },
                    },
                },
            },
        });

        if (!user) return null;

        return {
            ...user,
            roles: user.userRoles.map((ur) => ({
                id: ur.role.id,
                name: ur.role.name,
                permissions: ur.role.rolePermissions.map((rp) => ({
                    action: rp.permission.action,
                    resource: rp.permission.resource,
                })),
            })),
            userRoles: undefined,
        };
    }

    /**
     * Create a new user.
     */
    async create(data: CreateUserInput, createdBy: string) {
        const scope = writerScope(createdBy);
        const { tenantId, storeId } = scope;
        const existing = await prisma.user.findUnique({ where: { email: data.email, tenantId }, select: { id: true } });
        if (existing) {
            throw new ServiceError('Email already exists', 409);
        }

        const passwordHash = await hashPassword(data.password);

        return withScopedTransaction(scope, async tx => {
            const roleIds = await lockRoles(tx, tenantId, data.roleIds);
            await requireCapability(tx, scope, 'create:users');
            const created = await tx.user.create({
                data: { tenantId, email: data.email, passwordHash, fullName: data.fullName },
                select: { id: true, email: true, fullName: true, status: true, createdAt: true },
            });
            await assignRoles(tx, tenantId, created.id, roleIds ?? []);
            await tx.auditLog.create({ data: {
                tenantId, storeId, userId: scope.actorId, action: 'CREATE_USER', resourceType: 'users',
                resourceId: created.id, newValue: JSON.stringify({ email: data.email, fullName: data.fullName, roleIds }),
            } });
            return created;
        });
    }

    /**
     * Update a user.
     */
    async update(id: string, data: UpdateUserInput, updatedBy: string) {
        const scope = writerScope(updatedBy);
        const { tenantId, storeId } = scope;
        return withScopedTransaction(scope, async tx => {
            const previous = await lockTarget(tx, tenantId, id);
            const roleIds = await lockRoles(tx, tenantId, data.roleIds);
            await requireCapability(tx, scope, 'update:users');
            const where = { tenantId, userId: id };
            const oldIds = roleIds === undefined ? undefined :
                (await tx.userRole.findMany({ where, select: { roleId: true } })).map(row => row.roleId).sort();
            const changes = {
                ...(data.email !== undefined && { email: data.email }),
                ...(data.fullName !== undefined && { fullName: data.fullName }),
                ...(data.status !== undefined && { status: data.status }),
            };
            const updated = await tx.user.update({
                where: { id, tenantId, deletedAt: null }, data: changes,
                select: { id: true, email: true, fullName: true, status: true, updatedAt: true },
            });
            // Omission preserves assignments. An explicit [] clears them.
            if (roleIds !== undefined) {
                const removed = await tx.userRole.deleteMany({ where });
                if (removed.count !== oldIds?.length) throw new AppError(409, 'User roles changed');
                await assignRoles(tx, tenantId, id, roleIds);
            }
            await tx.auditLog.create({ data: {
                tenantId, storeId, userId: scope.actorId, action: 'UPDATE_USER', resourceType: 'users', resourceId: id,
                oldValue: JSON.stringify({ ...previous, roleIds: oldIds }),
                newValue: JSON.stringify({ ...changes, roleIds }),
            } });
            return updated;
        });
    }

    /**
     * Soft delete a user.
     */
    async delete(id: string, deletedBy: string) {
        const scope = writerScope(deletedBy);
        const { tenantId, storeId } = scope;
        return withScopedTransaction(scope, async tx => {
            const user = await lockTarget(tx, tenantId, id);
            await requireCapability(tx, scope, 'delete:users');
            await tx.user.update({
                where: { id, tenantId, deletedAt: null }, data: { deletedAt: new Date() }, select: { id: true },
            });
            await tx.auditLog.create({ data: {
                tenantId, storeId, userId: scope.actorId, action: 'DELETE_USER', resourceType: 'users', resourceId: id,
                oldValue: JSON.stringify({ email: user.email, status: user.status }),
            } });
            return { message: 'User deactivated successfully' };
        });
    }
}

export class ServiceError extends Error {
    statusCode: number;
    constructor(message: string, statusCode: number) {
        super(message);
        this.name = 'ServiceError';
        this.statusCode = statusCode;
    }
}
