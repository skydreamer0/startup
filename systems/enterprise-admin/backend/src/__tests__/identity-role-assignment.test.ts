import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContext } from '../lib/tenant.context';
import { UsersService } from '../modules/users/users.service';

const db = vi.hoisted(() => ({
    transaction: vi.fn(), access: vi.fn(), existing: vi.fn(), hash: vi.fn(),
    tx: {
        $queryRaw: vi.fn(), user: { update: vi.fn(), create: vi.fn() },
        userRole: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
        auditLog: { create: vi.fn() },
    },
}));
vi.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: db.existing } } }));
vi.mock('../lib/password', () => ({ hashPassword: db.hash }));
vi.mock('../platform/access/scoped-db', () => ({ withScopedTransaction: db.transaction }));
vi.mock('../platform/access/capabilities', () => ({ requireCapability: db.access }));

const scope = { tenantId: 'tenant', storeId: 'store', actorId: 'operator' };
const actor = scope.actorId;
const userId = 'target';
const previous = { email: 'fixture@example.test', fullName: 'First', status: 'active' };
const created = { ...previous, id: userId, createdAt: new Date('2026-11-01T00:00:00Z') };
const service = new UsersService();
const run = <T>(fn: () => Promise<T>) => tenantContext.run({ ...scope, plan: 'pro' }, fn);
const tx = db.tx;
const roles = tx.userRole;
const denied = { statusCode: 400, errorCode: 'INVALID_USER_ROLES' };

describe('scoped user writes keep profile, role replacement and audit in one transaction', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        db.transaction.mockImplementation((_scope: unknown, fn: (instance: typeof tx) => Promise<unknown>) => fn(tx));
        db.existing.mockResolvedValue(null);
        db.hash.mockResolvedValue('PRIVATE-HASH');
        tx.$queryRaw.mockResolvedValueOnce([previous]);
        tx.user.update.mockResolvedValue({ id: userId });
        tx.user.create.mockResolvedValue(created);
        roles.findMany.mockResolvedValue([{ roleId: 'before' }]);
        roles.deleteMany.mockResolvedValue({ count: 1 });
        roles.createMany.mockResolvedValue({ count: 2 });
    });

    it('locks a live tenant user and ordered active roles before any changes, then records both sets', async () => {
        tx.$queryRaw.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
        const request = { fullName: 'Next', roleIds: ['b', 'a'], version: 1 as const };
        await run(() => service.update(userId, request, actor));
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.transaction).toHaveBeenCalledWith(scope, expect.any(Function));
        const [target, selection] = tx.$queryRaw.mock.calls;
        expect(target[0].join('?')).toMatch(/FROM users\s+WHERE tenant_id=\? AND id=\? AND deleted_at IS NULL FOR NO KEY UPDATE/);
        expect(target.slice(1)).toEqual([scope.tenantId, userId]);
        expect(selection[0].join('?')).toMatch(/FROM roles WHERE tenant_id=\? AND deleted_at IS NULL\s+AND id IN \(\?\) ORDER BY id FOR SHARE/);
        expect(selection[1]).toBe(scope.tenantId);
        expect(selection[2].values).toEqual(['a', 'b']);
        expect(request.roleIds).toEqual(['b', 'a']);
        expect(db.access).toHaveBeenCalledWith(tx, scope, 'update:users');
        expect(db.access.mock.invocationCallOrder[0]).toBeGreaterThan(tx.$queryRaw.mock.invocationCallOrder[1]);
        expect(tx.user.update.mock.calls[0][0]).toMatchObject({
            where: { tenantId: scope.tenantId, id: userId, deletedAt: null }, data: { fullName: 'Next' },
        });
        const where = { tenantId: scope.tenantId, userId };
        expect(roles.findMany).toHaveBeenCalledWith({ where, select: { roleId: true } });
        expect(roles.deleteMany).toHaveBeenCalledWith({ where });
        expect(roles.createMany).toHaveBeenCalledWith({ data: [{ ...where, roleId: 'a' }, { ...where, roleId: 'b' }] });
        expect(tx.auditLog.create).toHaveBeenCalledWith({ data: {
            tenantId: scope.tenantId, storeId: scope.storeId, userId: actor, resourceId: userId, resourceType: 'users',
            action: 'UPDATE_USER', oldValue: JSON.stringify({ ...previous, roleIds: ['before'] }),
            newValue: JSON.stringify({ fullName: 'Next', roleIds: ['a', 'b'] }),
        } });
    });

    it('leaves roles untouched when omitted and deletes only after explicit removal', async () => {
        await run(() => service.update(userId, { fullName: 'Next' }, actor));
        expect(roles.findMany).not.toHaveBeenCalled();
        expect(roles.deleteMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create.mock.calls[0][0].data.oldValue).toBe(JSON.stringify(previous));
        tx.$queryRaw.mockResolvedValueOnce([previous]);
        await run(() => service.update(userId, { roleIds: [] }, actor));
        expect(roles.deleteMany).toHaveBeenCalledTimes(1);
        expect(roles.createMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create.mock.calls[1][0].data.newValue).toBe(JSON.stringify({ roleIds: [] }));
    });

    it.each([
        { reason: 'duplicate', roleIds: ['a', 'a'] },
        { reason: 'partially matched', roleIds: ['a', 'not-visible'] },
    ])('refuses a $reason selection before touching the profile or roles', async ({ roleIds }) => {
        tx.$queryRaw.mockResolvedValueOnce([{ id: 'a' }]);
        await expect(run(() => service.update(userId, { fullName: 'Next', roleIds }, actor))).rejects.toMatchObject(denied);
        expect(tx.user.update).not.toHaveBeenCalled();
        expect(roles.deleteMany).not.toHaveBeenCalled();
        expect(roles.createMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('rejects a mismatched actor, missing target or loss of grant before writing', async () => {
        await expect(run(() => service.update(userId, { roleIds: [] }, userId))).rejects.toMatchObject({ statusCode: 403 });
        expect(db.transaction).not.toHaveBeenCalled();
        tx.$queryRaw.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([previous]);
        await expect(run(() => service.update(userId, { roleIds: [] }, actor))).rejects.toMatchObject({ statusCode: 404 });
        db.access.mockRejectedValue(new Error('revoked'));
        await expect(run(() => service.update(userId, { roleIds: [] }, actor))).rejects.toThrow('revoked');
        expect(tx.user.update).not.toHaveBeenCalled();
        expect(roles.deleteMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('aborts incomplete assignment, stale deletion and failed audit inside the same writer callback', async () => {
        const replace = () => run(() => service.update(userId, { roleIds: ['a'] }, actor));
        tx.$queryRaw.mockResolvedValueOnce([{ id: 'a' }]);
        roles.createMany.mockResolvedValueOnce({ count: 0 });
        await expect(replace()).rejects.toMatchObject(denied);
        tx.$queryRaw.mockResolvedValueOnce([previous]).mockResolvedValueOnce([{ id: 'a' }]);
        roles.deleteMany.mockResolvedValueOnce({ count: 0 });
        await expect(replace()).rejects.toMatchObject({ statusCode: 409 });
        expect(roles.createMany).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        tx.$queryRaw.mockResolvedValueOnce([previous]);
        tx.auditLog.create.mockRejectedValueOnce(new Error('audit unavailable'));
        await expect(run(() => service.update(userId, { roleIds: [] }, actor))).rejects.toThrow('audit unavailable');
    });

    it('audits create and soft delete under their original grants without credentials', async () => {
        const input = { email: previous.email, fullName: previous.fullName, password: 'PRIVATE', roleIds: ['a', 'b'] };
        tx.$queryRaw.mockReset().mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]).mockResolvedValueOnce([previous]);
        expect(await run(() => service.create(input, actor))).toEqual(created);
        expect(db.access).toHaveBeenCalledWith(tx, scope, 'create:users');
        expect(tx.user.create.mock.calls[0][0].data).toEqual({
            tenantId: scope.tenantId, email: input.email, fullName: input.fullName, passwordHash: 'PRIVATE-HASH',
        });
        expect(tx.auditLog.create.mock.calls[0][0].data.newValue).toBe(JSON.stringify({
            email: input.email, fullName: input.fullName, roleIds: ['a', 'b'],
        }));
        expect(await run(() => service.delete(userId, actor))).toEqual({ message: 'User deactivated successfully' });
        expect(db.access).toHaveBeenCalledWith(tx, scope, 'delete:users');
        expect(tx.auditLog.create.mock.calls[1][0].data.action).toBe('DELETE_USER');
        expect(JSON.stringify(tx.auditLog.create.mock.calls)).not.toContain('PRIVATE');
        expect(db.transaction).toHaveBeenCalledTimes(2);
    });
});
