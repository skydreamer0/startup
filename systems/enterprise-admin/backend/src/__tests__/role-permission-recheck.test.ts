import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContext } from '../lib/tenant.context';
import { RolesController } from '../modules/roles/roles.controller';
import { updateRolePermissionsRequest, updateRolePermissionsSchema } from '../modules/roles/roles.schema';
import { AppError } from '../lib/errors';
import { RolesService, auditRoleReplacementDenied } from '../modules/roles/roles.service';

const db = vi.hoisted(() => ({
    transaction: vi.fn(), access: vi.fn(), writeOpen: vi.fn(),
    tx: {
        $queryRaw: vi.fn(),
        rolePermission: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
        auditLog: { create: vi.fn() },
        role: { findUniqueOrThrow: vi.fn() },
    },
}));
vi.mock('../lib/prisma', () => ({ prisma: {} }));
vi.mock('../lib/password', () => ({ hashPassword: vi.fn() }));
vi.mock('../platform/access/scoped-db', () => ({ withScopedTransaction: db.transaction }));
vi.mock('../platform/access/capabilities', () => ({ requireCapability: db.access }));
vi.mock('../platform/recovery/runtime-hold', () => ({ assertDatabaseWriteOpen: db.writeOpen }));

const scope = { tenantId: 'store', storeId: 'store', actorId: 'editor' };
const tx = db.tx;
const roleId = 'target';
const permission = { id: 'read', action: 'read', resource: 'products' };
function replace(ifMatch?: string, actorId = scope.actorId, permissionIds = [permission.id]) {
    return tenantContext.run({ ...scope, actorId, plan: 'pro' },
        () => new RolesService().updatePermissions(roleId, { permissionIds }, ifMatch));
}
function version(sorted: string[], id = roleId) {
    const hex = createHash('sha256').update(JSON.stringify([id, sorted]), 'utf8').digest('hex');
    return '"sha256-' + hex + '"';
}
async function controllerPut(ifMatch?: string, body: unknown = { permissionIds: [permission.id] }) {
    const req = { get: vi.fn((name: string) => name === 'If-Match' ? ifMatch : undefined),
        params: { id: roleId }, body };
    const res = { json: vi.fn(), setHeader: vi.fn() };
    const next = vi.fn();
    await tenantContext.run({ ...scope, plan: 'pro' }, () => new RolesController()
        .updatePermissions(req as unknown as Request, res as unknown as Response, next));
    expect(req.get).toHaveBeenCalledWith('If-Match');
    return { ...res, next };
}
function expectUnchanged() {
    expect(tx.rolePermission.findMany).not.toHaveBeenCalled();
    expect(tx.rolePermission.deleteMany).not.toHaveBeenCalled();
    expect(tx.rolePermission.createMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.role.findUniqueOrThrow).not.toHaveBeenCalled();
}

describe('role permission replacement at the target lock', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        db.transaction.mockImplementation((_scope: unknown, run: (instance: typeof tx) => Promise<unknown>) => run(tx));
        tx.$queryRaw.mockResolvedValue([{ id: roleId }]);
        tx.rolePermission.findMany.mockResolvedValue([{ permissionId: 'update' }]);
        tx.role.findUniqueOrThrow.mockResolvedValue({
            id: roleId, name: 'Fixture', description: null, rolePermissions: [{ permission }],
        });
    });

    function expectRefusal(reason: string) {
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.transaction).toHaveBeenCalledWith(scope, expect.any(Function));
        expect(db.writeOpen).toHaveBeenCalledExactlyOnceWith(tx);
        expect(tx.auditLog.create.mock.calls).toEqual([[{ data: {
            tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId,
            action: 'ROLE_PERMISSIONS_DENIED', resourceType: 'roles', resourceId: 'permissions', reason,
        } }]]);
        expect(db.writeOpen.mock.invocationCallOrder[0]).toBeLessThan(tx.auditLog.create.mock.invocationCallOrder[0]);
        expect(tx.rolePermission.findMany).not.toHaveBeenCalled();
        expect(tx.rolePermission.deleteMany).not.toHaveBeenCalled();
        expect(tx.rolePermission.createMany).not.toHaveBeenCalled();
        expect(tx.role.findUniqueOrThrow).not.toHaveBeenCalled();
    }

    it('records only the authenticated editor and a fixed operation on entry refusal', async () => {
        await tenantContext.run({ ...scope, plan: 'pro' }, auditRoleReplacementDenied);
        expectRefusal('ENTRY');
        expect(tx.$queryRaw).not.toHaveBeenCalled();
        expect(db.access).not.toHaveBeenCalled();
    });

    it.each(['CHECK', 'AFTER_LOCK'])('commits a %s refusal before reporting the permission error', async stage => {
        const denied = new AppError(403, 'Permission denied');
        if (stage === 'AFTER_LOCK') db.access.mockResolvedValueOnce(undefined);
        db.access.mockRejectedValueOnce(denied);
        let completed = false;
        db.transaction.mockImplementationOnce(async (_scope: unknown, run: (instance: typeof tx) => Promise<unknown>) => {
            const result = await run(tx);
            expectRefusal(stage);
            completed = true;
            return result;
        });
        await expect(replace(version(['update']))).rejects.toBe(denied);
        expect(completed).toBe(true);
        expect(tx.$queryRaw).toHaveBeenCalledTimes(stage === 'AFTER_LOCK' ? 1 : 0);
    });

    it('never reports a recorded refusal while held or if the audit write fails', async () => {
        const hold = new AppError(503, 'Recovery hold');
        db.writeOpen.mockRejectedValueOnce(hold);
        db.access.mockRejectedValueOnce(new AppError(403, 'Permission denied'));
        await expect(replace()).rejects.toBe(hold);
        expectUnchanged();
        const failed = new Error('audit unavailable');
        tx.auditLog.create.mockRejectedValueOnce(failed);
        db.access.mockRejectedValueOnce(new AppError(403, 'Permission denied'));
        await expect(replace()).rejects.toBe(failed);
        expect(tx.rolePermission.deleteMany).not.toHaveBeenCalled();
        expect(tx.rolePermission.createMany).not.toHaveBeenCalled();
    });

    it('propagates database errors without inventing a role refusal', async () => {
        const unavailable = new AppError(503, 'Unavailable');
        db.access.mockRejectedValueOnce(unavailable);
        await expect(replace()).rejects.toBe(unavailable);
        expectUnchanged();
        expect(db.writeOpen).not.toHaveBeenCalled();
    });

    it('checks the same scope after the tenant role lock and before reading the old set', async () => {
        const result = await replace();
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.transaction).toHaveBeenCalledWith(scope, expect.any(Function));
        expect(db.access.mock.calls).toEqual([[tx, scope, 'update:roles'], [tx, scope, 'update:roles']]);
        const [sql, id, tenant] = tx.$queryRaw.mock.calls[0];
        expect(sql.join('?')).toMatch(/FROM roles\s+WHERE id=\? AND tenant_id=\? AND deleted_at IS NULL FOR UPDATE/);
        expect([id, tenant]).toEqual([roleId, scope.tenantId]);
        expect(db.access.mock.invocationCallOrder[0]).toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[0]);
        expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.access.mock.invocationCallOrder[1]);
        expect(db.access.mock.invocationCallOrder[1]).toBeLessThan(tx.rolePermission.findMany.mock.invocationCallOrder[0]);
        expect(tx.rolePermission.deleteMany).toHaveBeenCalledWith({ where: { roleId } });
        expect(tx.rolePermission.createMany).toHaveBeenCalledWith({ data: [{ roleId, permissionId: permission.id }] });
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId, resourceId: roleId,
            action: 'UPDATE_ROLE_PERMISSIONS', oldValue: '["update"]', newValue: '["read"]',
        }) });
        expect(result.permissions).toEqual([permission]);
    });

    it.each([undefined, version(['update'])])('does not replace if access changes while waiting (If-Match %s)', async ifMatch => {
        let entered!: () => void;
        let unlock!: () => void;
        const waiting = new Promise<void>(resolve => { entered = resolve; });
        const released = new Promise<void>(resolve => { unlock = resolve; });
        tx.$queryRaw.mockImplementationOnce(async () => {
            entered();
            await released;
            return [{ id: roleId }];
        });
        const result = replace(ifMatch);
        await waiting;
        expect(db.access).toHaveBeenCalledTimes(1);
        expectUnchanged();
        const denied = { statusCode: 403 };
        db.access.mockRejectedValueOnce(denied);
        unlock();
        await expect(result).rejects.toBe(denied);
        expect(db.access).toHaveBeenCalledTimes(2);
        expectUnchanged();
    });

    it('still rejects missing or archived targets and checks access before consulting the role', async () => {
        db.access.mockRejectedValueOnce({ statusCode: 403 });
        await expect(replace()).rejects.toMatchObject({ statusCode: 403 });
        expect(tx.$queryRaw).not.toHaveBeenCalled();
        tx.$queryRaw.mockResolvedValueOnce([]);
        await expect(replace()).rejects.toMatchObject({ statusCode: 404 });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
        expectUnchanged();
    });

    it('announces support on the list and exposes the capability without changing the v1 body', async () => {
        const list = vi.spyOn(RolesService.prototype, 'list').mockResolvedValue([]);
        try {
            const res = { json: vi.fn(), setHeader: vi.fn() };
            const next = vi.fn();
            await new RolesController().list({} as Request, res as unknown as Response, next);
            expect(next).not.toHaveBeenCalled();
            expect(res.setHeader).toHaveBeenCalledWith('Role-Set-Versioning', 'sha256-v1');
            expect(res.setHeader).toHaveBeenCalledWith('Access-Control-Expose-Headers', 'Role-Set-Versioning');
            expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
            expect(res.json).toHaveBeenCalledWith({ success: true, data: [] });
        } finally {
            list.mockRestore();
        }
    });

    it('compares the original set after the lock when two editors start from the same version', async () => {
        const initial = version(['update']);
        let entered!: () => void, unlock!: () => void;
        const pending = new Promise<void>(resolve => { entered = resolve; });
        const released = new Promise<void>(resolve => { unlock = resolve; });
        tx.$queryRaw.mockImplementationOnce(async () => {
            entered();
            await released;
            return [{ id: roleId }];
        });
        const second = replace(initial, 'second', ['update', 'create']);
        await pending;
        expectUnchanged();
        await replace(initial, 'first');
        tx.rolePermission.findMany.mockResolvedValue([{ permissionId: permission.id }]);
        unlock();
        await expect(second).rejects.toMatchObject({ statusCode: 412, errorCode: 'ROLE_SET_CHANGED' });
        expect(tx.rolePermission.findMany).toHaveBeenCalledTimes(2);
        expect(tx.rolePermission.deleteMany).toHaveBeenCalledTimes(1);
        expect(tx.rolePermission.createMany).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            userId: 'first', oldValue: '["update"]', newValue: '["read"]',
        }) });
        expect(tx.role.findUniqueOrThrow).toHaveBeenCalledTimes(1);
    });

    it('binds a single version to its role and compares the set independently of repository order', async () => {
        tx.rolePermission.findMany.mockResolvedValue([{ permissionId: 'update' }, { permissionId: 'create' }]);
        const otherRole = await controllerPut(version(['create', 'update'], 'another-role'));
        expect(otherRole.next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 412, errorCode: 'ROLE_SET_CHANGED' }));
        expect(otherRole.setHeader).not.toHaveBeenCalled();
        expect(otherRole.json).not.toHaveBeenCalled();
        expect(tx.rolePermission.deleteMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        const original = version(['create', 'update']);
        const response = await controllerPut(original);
        expect(response.next).not.toHaveBeenCalled();
        expect(response.setHeader).toHaveBeenCalledWith('Role-Set-Matched', original);
        expect(response.setHeader).toHaveBeenCalledWith('Access-Control-Expose-Headers', 'Role-Set-Matched');
        expect(response.json).toHaveBeenCalledWith({ success: true, data: {
            id: roleId, name: 'Fixture', description: null, permissions: [permission],
        } });
    });

    it('requires disjoint legacy and versioned bodies, including an empty set', () => {
        const permissionIds = ['00000000-0000-4000-8000-000000000001'];
        const roleSet = { permissionIds, version: version(['update']) };
        expect(updateRolePermissionsRequest.parse({ permissionIds })).toEqual({ permissionIds });
        expect(updateRolePermissionsRequest.parse({ roleSet })).toEqual({ roleSet });
        expect(updateRolePermissionsRequest.parse({ roleSet: { ...roleSet, permissionIds: [] } }))
            .toEqual({ roleSet: { ...roleSet, permissionIds: [] } });
        expect(updateRolePermissionsSchema.safeParse({ roleSet }).success).toBe(false);
        for (const bad of [
            { roleSet, permissionIds }, { roleSet, permissionIds: [] }, { roleSet: null, permissionIds },
            { roleSet: { permissionIds } }, { roleSet: { ...roleSet, version: '*' } },
            { roleSet: { ...roleSet, permissionIds: ['bad'] } }, { roleSet, resultVersion: 2 },
            { roleSet: { ...roleSet, permissionId: permissionIds[0] } },
        ]) expect(updateRolePermissionsRequest.safeParse(bad).success).toBe(false);
        expectUnchanged();
    });

    it.each([undefined, version([]), 'W/' + version(['update'])])('rejects a lost or changed header (%s) before a write', async header => {
        const body = updateRolePermissionsRequest.parse({ roleSet: { permissionIds: [], version: version(['update']) } });
        const response = await controllerPut(header, body);
        expect(response.next).toHaveBeenCalledWith(expect.objectContaining({
            statusCode: 400, errorCode: 'INVALID_ROLE_SET_VERSION',
        }));
        expect(db.transaction).not.toHaveBeenCalled();
        expect(response.setHeader).not.toHaveBeenCalled();
        expect(response.json).not.toHaveBeenCalled();
        expectUnchanged();
    });

    it('requires a current version after a transport match and projects only permission IDs to the writer', async () => {
        const stale = version([]);
        const request = (tag: string) => updateRolePermissionsRequest.parse({ roleSet: { permissionIds: [], version: tag } });
        const rejected = await controllerPut(stale, request(stale));
        expect(rejected.next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 412, errorCode: 'ROLE_SET_CHANGED' }));
        expect(tx.rolePermission.deleteMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        const current = version(['update']);
        tx.role.findUniqueOrThrow.mockResolvedValue({ id: roleId, name: 'Fixture', description: null, rolePermissions: [] });
        const result = await controllerPut(current, request(current));
        expect(result.next).not.toHaveBeenCalled();
        expect(result.setHeader).toHaveBeenCalledWith('Role-Set-Matched', current);
        expect(tx.rolePermission.createMany).toHaveBeenCalledWith({ data: [] });
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            oldValue: '["update"]', newValue: '[]',
        }) });
    });

    it('keeps legacy requests headerless, and accepts the exact empty original set', async () => {
        const legacy = await controllerPut();
        expect(legacy.next).not.toHaveBeenCalled();
        expect(legacy.json).toHaveBeenCalledTimes(1);
        expect(legacy.setHeader).not.toHaveBeenCalled();
        tx.rolePermission.findMany.mockResolvedValue([]);
        const empty = await controllerPut(version([]));
        expect(empty.setHeader).toHaveBeenCalledWith('Role-Set-Matched', version([]));
        expect(tx.auditLog.create).toHaveBeenCalledTimes(2);
    });

    it.each(['', '*', 'W/' + version([]), version([]).slice(1, -1), version([]) + ', ' + version([]),
        version([]).toUpperCase(), '"sha256-ab"'])('never downgrades a malformed conditional PUT (%s)', async value => {
        const response = await controllerPut(value);
        expect(response.next).toHaveBeenCalledWith(expect.objectContaining({
            statusCode: 400, errorCode: 'INVALID_ROLE_SET_VERSION',
        }));
        expect(response.setHeader).not.toHaveBeenCalled();
        expect(response.json).not.toHaveBeenCalled();
        expectUnchanged();
    });
});
