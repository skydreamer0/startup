import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthController } from '../modules/auth/auth.controller';
import { UsersController } from '../modules/users/users.controller';
import { UsersService } from '../modules/users/users.service';
import { RolesController } from '../modules/roles/roles.controller';
import { AuditLogsController } from '../modules/audit-logs/audit-logs.controller';
import { TenantsController } from '../modules/tenants/tenants.controller';
import { TenantsService } from '../modules/tenants/tenants.service';

const store = vi.hoisted(() => ({
    user: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    auditLog: { findMany: vi.fn(), count: vi.fn() },
    role: { findMany: vi.fn() }, permission: { findMany: vi.fn() },
}));
vi.mock('../lib/prisma', () => ({ prisma: store, basePrisma: {} }));
vi.mock('../lib/password', () => ({ hashPassword: vi.fn(), verifyPassword: vi.fn() }));
vi.mock('../lib/jwt', () => ({ signAccessToken: vi.fn(), signRefreshToken: vi.fn(), verifyRefreshToken: vi.fn() }));
vi.mock('../platform/access/scoped-db', () => ({ withScopedTransaction: vi.fn() }));

const createdAt = new Date('2026-12-11T01:02:03.000Z');
const id = '00000000-0000-4000-8000-000000000001';
const person = { id, email: 'synthetic@example.test', fullName: 'Fixture' };
const internal = { passwordHash: 'PRIVATE', employeeCode: 'PRIVATE', totpSecret: 'PRIVATE', failedLoginAttempts: 4,
    oldValue: 'PRIVATE', newValue: 'PRIVATE', userAgent: 'PRIVATE', accessToken: 'PRIVATE', tenantId: 'PRIVATE' };
const permission = { id, action: 'read', resource: 'users' };
const role = { id, name: 'Fixture', rolePermissions: [{ permission: { ...permission, ...internal } }], ...internal };
const user = { ...person, status: 'active', lastLoginAt: null, createdAt, updatedAt: createdAt, userRoles: [{ role }], ...internal };
const meta = { page: 1, limit: 20, total: 1 };

async function call(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>, extras: object = {}) {
    const json = vi.fn(), next = vi.fn();
    const request = { params: { id }, validatedQuery: { page: 1, limit: 20 }, user: { userId: id }, ...extras };
    await handler(request as unknown as Request, { json, setHeader: vi.fn() } as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledTimes(1);
    const result: unknown = json.mock.calls[0][0];
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    return result;
}

describe('identity handlers use explicit wire fields even with extra repository columns', () => {
    beforeEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

    it('limits /me to active roles and the intersection of current and middleware permissions', async () => {
        const elevated = { ...role, rolePermissions: [...role.rolePermissions,
            { permission: { ...permission, action: 'update' } }] };
        store.user.findUnique.mockResolvedValue({ ...user, userRoles: [{ role: elevated }] });
        const read = (permissions: string[]) => call(new AuthController().me, { user: { userId: id, permissions } });
        const expected = { ...person, status: 'active', lastLoginAt: null, createdAt: createdAt.toISOString(), roles: ['Fixture'] };
        expect(await read(['read:users', 'read:reports'])).toEqual({
            success: true, data: { ...expected, permissions: ['read:users'] },
        });
        expect(await read([])).toEqual({ success: true, data: { ...expected, permissions: [] } });
        const query = store.user.findUnique.mock.calls[0][0];
        expect(query.where).toEqual({ id, deletedAt: null, status: 'active' });
        expect(query.select.userRoles.where).toEqual({ role: { deletedAt: null } });
        expect(query.select.userRoles.select.role.select.rolePermissions.select.permission.select)
            .toEqual({ action: true, resource: true });
        store.user.findUnique.mockResolvedValue({ ...user, userRoles: [] });
        expect(await read(['read:users'])).toEqual({ success: true, data: { ...expected, roles: [], permissions: [] } });
    });

    it('users list and detail have distinct time and permission projections', async () => {
        store.user.findMany.mockResolvedValue([user]);
        store.user.count.mockResolvedValue(1);
        store.user.findUnique.mockResolvedValue(user);
        const users = new UsersController();
        const publicUser = { ...person, status: 'active', lastLoginAt: null, createdAt: createdAt.toISOString() };
        expect(await call(users.list)).toEqual({ success: true, data: [{ ...publicUser, roles: [{ id, name: 'Fixture' }] }], meta });
        expect(store.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        }));
        expect(store.user.findMany.mock.calls[0][0].select.userRoles.where).toEqual({ role: { deletedAt: null } });
        expect(await call(users.getById)).toEqual({ success: true, data: { ...publicUser, updatedAt: createdAt.toISOString(),
            roles: [{ id, name: 'Fixture', permissions: [{ action: 'read', resource: 'users' }] }] } });
        expect(store.user.findUnique.mock.calls[0][0].select).not.toHaveProperty('failedLoginAttempts');
        expect(store.user.findUnique.mock.calls[0][0].select.userRoles.where).toEqual({ role: { deletedAt: null } });
    });

    it('does not copy envelope markers into the existing user update audit input', async () => {
        const update = vi.spyOn(UsersService.prototype, 'update').mockResolvedValue({
            ...person, status: 'active', updatedAt: createdAt, ...internal,
        });
        expect(await call(new UsersController().update, { body: { version: 1, fullName: person.fullName, roleIds: [id] } }))
            .toEqual({ success: true, data: { ...person, status: 'active', updatedAt: createdAt.toISOString() } });
        expect(update).toHaveBeenCalledWith(id, { fullName: person.fullName, roleIds: [id] }, id);
    });

    it('keeps stable role ordering, declared permission metadata and current plan fields', async () => {
        store.role.findMany.mockResolvedValue([{ ...role, description: null, isSystem: false, createdAt }]);
        store.permission.findMany.mockResolvedValue([{ ...permission, ...internal, description: null, createdAt, updatedAt: createdAt }]);
        const roles = new RolesController();
        expect(await call(roles.list)).toEqual({ success: true, data: [{ id, name: 'Fixture', description: null,
            isSystem: false, createdAt: createdAt.toISOString(), permissions: [permission] }] });
        expect(store.role.findMany).toHaveBeenCalledWith(expect.objectContaining({
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }));
        expect(await call(roles.listPermissions)).toEqual({ success: true, data: [{ ...permission, description: null,
            createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString() }] });
        vi.spyOn(TenantsService, 'getCurrentPlan').mockResolvedValue({ plan: 'starter', features: ['users:crud'], ...internal });
        expect(await call(TenantsController.getMyPlan)).toEqual({ success: true, data: { plan: 'starter', features: ['users:crud'] } });
    });

    it('neither requests raw audit changes nor serializes them from a wider historical result', async () => {
        const audit = { id, action: 'UPDATE_USER', resourceType: 'users', resourceId: id, ipAddress: null };
        store.auditLog.findMany.mockResolvedValue([{ ...audit, ...internal, createdAt, user: { ...person, ...internal } }]);
        store.auditLog.count.mockResolvedValue(1);
        expect(await call(new AuditLogsController().list)).toEqual({ success: true, meta,
            data: [{ ...audit, createdAt: createdAt.toISOString(), user: person }] });
        const query = store.auditLog.findMany.mock.calls[0][0];
        expect(query.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'asc' }]);
        expect(query.select).toEqual({ id: true, action: true, resourceType: true, resourceId: true, ipAddress: true,
            createdAt: true, user: { select: { id: true, fullName: true, email: true } } });
    });
});
