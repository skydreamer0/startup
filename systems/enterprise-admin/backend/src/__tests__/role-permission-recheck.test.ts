import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContext } from '../lib/tenant.context';
import { RolesService } from '../modules/roles/roles.service';

const db = vi.hoisted(() => ({
    transaction: vi.fn(), access: vi.fn(),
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

const scope = { tenantId: 'store', storeId: 'store', actorId: 'editor' };
const tx = db.tx;
const roleId = 'target';
const permission = { id: 'read', action: 'read', resource: 'products' };
function replace() {
    return tenantContext.run({ ...scope, plan: 'pro' },
        () => new RolesService().updatePermissions(roleId, { permissionIds: [permission.id] }));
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

    it('does not replace or record a success if the editor loses access during a wait', async () => {
        let entered!: () => void;
        let unlock!: () => void;
        const waiting = new Promise<void>(resolve => { entered = resolve; });
        const released = new Promise<void>(resolve => { unlock = resolve; });
        tx.$queryRaw.mockImplementationOnce(async () => {
            entered();
            await released;
            return [{ id: roleId }];
        });
        const result = replace();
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
});
