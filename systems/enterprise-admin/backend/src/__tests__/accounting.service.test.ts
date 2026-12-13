import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../lib/errors';
import { AccountingController } from '../modules/accounting/accounting.controller';
import { AccountingService } from '../modules/accounting/accounting.service';
import { MockProvider } from '../modules/accounting/providers/mock.provider';
import { QuickBooksProvider } from '../modules/accounting/providers/quickbooks.provider';
import { XeroProvider } from '../modules/accounting/providers/xero.provider';
import { TEST_TENANT_ID, withTenantContext } from './helpers/tenant-context';

const db = vi.hoisted(() => ({
    transaction: vi.fn(), readOrder: vi.fn(), order: vi.fn(), lock: vi.fn(), lookup: vi.fn(), create: vi.fn(),
    member: vi.fn(), store: vi.fn(), user: vi.fn(), tenant: vi.fn(), hold: vi.fn(),
    history: vi.fn(), count: vi.fn(),
}));
vi.mock('../lib/prisma', () => ({
    basePrisma: { tenant: { findUnique: db.tenant } },
    prisma: {
        order: { findUnique: db.readOrder },
        accountingSyncLog: { findMany: db.history, count: db.count },
        $transaction: (queries: Promise<unknown>[]) => Promise.all(queries),
    },
}));
vi.mock('../platform/access/scoped-db', () => ({ withScopedTransaction: db.transaction }));
vi.mock('../platform/recovery/runtime-hold', () => ({ assertDatabaseWriteOpen: db.hold }));

const scope = { tenantId: TEST_TENANT_ID, storeId: 'store-1', actorId: 'actor-1' };
const permission = 'manage:accounting';
const tx = {
    tenant: { findUnique: db.tenant }, user: { findFirst: db.user }, store: { findFirst: db.store },
    storeMembership: { findFirst: db.member }, $queryRaw: db.lock, order: { findUnique: db.order },
    accountingSyncLog: { findMany: db.lookup, create: db.create },
};
const mockSettings = { plan: 'pro', settings: '{"accountingProvider":"mock"}' };
const failed = { statusCode: 503, errorCode: 'INTEGRATION_NOT_CONFIGURED' };
const unknown = { statusCode: 503, errorCode: 'ACCOUNTING_OUTCOME_UNKNOWN' };
const externalId = 'MOCK-' + randomUUID();
const now = new Date('2026-01-02T00:00:00Z');
const row = { id: 'log-1', entityType: 'order', entityId: 'order-1', provider: 'mock', externalId,
    status: 'synced', createdAt: now, syncedAt: now, errorMessage: null };

const sync = (entity: 'order' | 'expense' = 'order', requestPermissions = [permission]) => withTenantContext(() =>
    entity === 'order' ? AccountingService.syncOrder('order-1') : AccountingService.syncExpense('expense-1'),
{ ...scope, requestPermissions });

function adapters() {
    // Nothing in this suite may consult installed providers or send requests.
    const live = [QuickBooksProvider, XeroProvider].flatMap(Adapter => [
        vi.spyOn(Adapter.prototype, 'isConfigured').mockReturnValue(true),
        vi.spyOn(Adapter.prototype, 'syncOrder').mockRejectedValue(new Error('external order call')),
        vi.spyOn(Adapter.prototype, 'syncExpense').mockRejectedValue(new Error('external expense call')),
    ]);
    const order = vi.spyOn(MockProvider.prototype, 'syncOrder').mockResolvedValue({ externalId });
    const expense = vi.spyOn(MockProvider.prototype, 'syncExpense').mockResolvedValue({ externalId });
    return { live, order, expense };
}
let spies: ReturnType<typeof adapters>;

describe('accounting simulation, no external effects', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        spies = adapters();
        db.transaction.mockImplementation(async (_scope, run) => run(tx));
        db.tenant.mockResolvedValue(mockSettings);
        db.store.mockResolvedValue({ id: scope.storeId });
        db.member.mockResolvedValue({ id: 'membership' });
        db.user.mockResolvedValue({ tenant: { plan: 'pro' }, userRoles: [{ role: { rolePermissions: [
            { permission: { action: 'manage', resource: 'accounting' } },
        ] } }] });
        db.readOrder.mockResolvedValue({ id: 'order-1' });
        db.order.mockResolvedValue({ id: 'order-1' });
        db.lock.mockImplementation(async (_sql, ...values) => [{ id: values[values.length - 1] }]);
        db.lookup.mockResolvedValue([]);
        db.create.mockImplementation(async ({ data }) => ({ ...data, id: 'log-1', createdAt: now, errorMessage: null }));
    });
    afterEach(() => {
        try {
            for (const spy of spies.live) expect(spy).not.toHaveBeenCalled();
        } finally { vi.restoreAllMocks(); }
    });

    it.each(['order', 'expense'] as const)('locks the %s source, then records a local ID-only simulation', async entity => {
        const id = entity + '-1';
        const result = await sync(entity);
        expect(result).toMatchObject({ alreadySynced: false, log: {
            provider: 'mock', entityType: entity, entityId: id, status: 'synced', externalId,
        } });
        expect(db.transaction).toHaveBeenCalledWith(scope, expect.any(Function), 'ReadCommitted');
        expect(db.lock.mock.calls[0][0].join('?')).toContain('FOR UPDATE');
        expect(db.lock.mock.calls[0].slice(1)).toEqual(entity === 'order'
            ? [scope.tenantId, scope.storeId, id] : [scope.tenantId, id]);
        expect(db.lock).toHaveBeenCalledBefore(db.lookup);
        expect(db.lookup).toHaveBeenCalledWith(expect.objectContaining({
            where: { tenantId: scope.tenantId, entityType: entity, entityId: id }, take: 2,
        }));
        expect(spies[entity]).toHaveBeenCalledWith(entity === 'order' ? { orderId: id } : { expenseId: id });
        expect(db.create).toHaveBeenCalledTimes(1);
        expect(db.create).toHaveBeenCalledWith(expect.objectContaining({
            data: { tenantId: scope.tenantId, provider: 'mock', entityType: entity, entityId: id,
                externalId, status: 'synced', syncedAt: expect.any(Date) },
        }));
        expect(db.hold).toHaveBeenCalledTimes(3);
        expect(db.tenant).toHaveBeenCalledTimes(3);
        if (entity === 'order') {
            expect(db.order).toHaveBeenCalledWith({
                where: { tenantId: scope.tenantId, storeId: scope.storeId, id, customer: { tenantId: scope.tenantId },
                    items: { every: { tenantId: scope.tenantId, product: { tenantId: scope.tenantId } } } },
                select: { id: true },
            });
        }
    });

    it.each(['order', 'expense'] as const)('reuses one matching local %s record, only after the scoped lock', async entity => {
        const prior = { ...row, entityType: entity, entityId: entity + '-1' };
        db.lookup.mockResolvedValueOnce([prior]);
        await expect(sync(entity)).resolves.toEqual({ log: prior, alreadySynced: true });
        expect(db.lock).toHaveBeenCalledBefore(db.lookup);
        expect(spies[entity]).not.toHaveBeenCalled();
        expect(db.create).not.toHaveBeenCalled();
    });

    it('does not use a log snapshot taken before a competing writer releases the source lock', async () => {
        let release!: () => void;
        let waiting!: () => void;
        const blocked = new Promise<void>(resolve => { waiting = resolve; });
        const resume = new Promise<void>(resolve => { release = resolve; });
        db.lock.mockImplementationOnce(async () => {
            waiting();
            await resume;
            return [{ id: row.entityId }];
        });
        const result = sync();
        await blocked;
        try {
            expect(db.lookup).not.toHaveBeenCalled();
            db.lookup.mockResolvedValueOnce([row]);
        } finally {
            release();
        }
        await expect(result).resolves.toEqual({ log: row, alreadySynced: true });
        expect(db.create).not.toHaveBeenCalled();
        expect(spies.order).not.toHaveBeenCalled();
    });

    it('rejects an unavailable or wrong-store source before returning a historical log', async () => {
        db.lookup.mockResolvedValue([row]);
        db.readOrder.mockResolvedValueOnce(null);
        await expect(sync()).rejects.toMatchObject({ statusCode: 404 });
        expect(db.tenant).not.toHaveBeenCalled();
        db.lock.mockResolvedValueOnce([]);
        await expect(sync('expense')).rejects.toMatchObject({ statusCode: 404 });
        db.order.mockResolvedValueOnce(null);
        await expect(sync()).rejects.toMatchObject({ statusCode: 404 });
        expect(db.lookup).not.toHaveBeenCalled();
        expect(db.create).not.toHaveBeenCalled();
    });

    it.each([null, '{', '{}', '{"accountingProvider":"unknown"}', '{"accountingProvider":"xero"}',
        '{"accountingProvider":"quickbooks"}'])('refuses a non-local configuration before claiming success (%s)', async settings => {
        db.tenant.mockResolvedValue({ plan: 'pro', settings });
        db.lookup.mockResolvedValue([row]);
        await expect(sync()).rejects.toMatchObject(failed);
        await expect(sync('expense')).rejects.toMatchObject(failed);
        expect(db.lookup).not.toHaveBeenCalled();
        expect(db.create).not.toHaveBeenCalled();
        expect(spies.order).not.toHaveBeenCalled();
        expect(spies.expense).not.toHaveBeenCalled();
    });

    it('does not return an external, unresolved, contradictory or ambiguous receipt as a local success', async () => {
        for (const rows of [
            [{ ...row, provider: 'quickbooks' }], [{ ...row, provider: 'xero', externalId: 'external' }],
            [{ ...row, status: 'pending', externalId: null, syncedAt: null }],
            [{ ...row, status: 'failed', externalId: null, syncedAt: null, errorMessage: 'private' }],
            [{ ...row, externalId: 'EXT-OLD' }], [{ ...row, externalId: externalId + '\n' }],
            [{ ...row, errorMessage: 'private' }], [{ ...row, entityId: 'another' }], [{ ...row, entityType: 'expense' }],
            [row, { ...row, id: 'other' }], [row, { ...row, id: 'other', provider: 'xero' }],
        ]) {
            db.lookup.mockResolvedValueOnce(rows);
            await expect(sync()).rejects.toMatchObject(unknown);
        }
        expect(spies.order).not.toHaveBeenCalled();
        expect(db.create).not.toHaveBeenCalled();
    });

    it('rechecks configuration, role and recovery hold after waiting, and checks the request permission ceiling', async () => {
        await expect(sync('order', [])).rejects.toMatchObject({ statusCode: 403 });
        expect(db.lock).not.toHaveBeenCalled();
        db.tenant.mockResolvedValueOnce(mockSettings).mockResolvedValueOnce({ plan: 'pro', settings: '{"accountingProvider":"xero"}' });
        await expect(sync()).rejects.toMatchObject(failed);
        db.hold.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new AppError(503, 'paused', 'RECOVERY_HOLD'));
        await expect(sync()).rejects.toMatchObject({ errorCode: 'RECOVERY_HOLD' });
        db.lock.mockImplementationOnce(async () => {
            db.user.mockResolvedValueOnce({ tenant: { plan: 'pro' }, userRoles: [] });
            return [{ id: 'order-1' }];
        });
        await expect(sync()).rejects.toMatchObject({ statusCode: 403 });
        expect(db.lookup).not.toHaveBeenCalled();
        expect(db.create).not.toHaveBeenCalled();
    });

    it('keeps the final permission check inside the same transaction as the simulation result', async () => {
        const committed = vi.fn();
        db.transaction.mockImplementationOnce(async (_scope, run) => {
            const result = await run(tx);
            committed();
            return result;
        });
        db.create.mockImplementationOnce(async () => {
            db.member.mockResolvedValueOnce(null);
            return row;
        });
        await expect(sync()).rejects.toMatchObject({ statusCode: 403 });
        expect(db.create).toHaveBeenCalledTimes(1);
        expect(committed).not.toHaveBeenCalled();
    });

    it('does not record a failed or malformed simulator acknowledgement as an external result', async () => {
        spies.order.mockResolvedValueOnce({ externalId: 'EXT-123' }).mockRejectedValueOnce(new Error('private'))
            .mockRejectedValueOnce(new AppError(400, 'private adapter details'));
        await expect(sync()).rejects.toMatchObject(unknown);
        await expect(sync()).rejects.toMatchObject(unknown);
        await expect(sync()).rejects.toMatchObject(unknown);
        expect(db.create).not.toHaveBeenCalled();
        db.create.mockResolvedValueOnce({ ...row, externalId: 'MOCK-' + randomUUID() });
        await expect(sync()).rejects.toMatchObject(unknown);
        expect(db.create).toHaveBeenCalledTimes(1);
    });

    it('on a lost commit reply, never appends a false failure or automatically invokes the simulator again', async () => {
        db.transaction.mockImplementationOnce(async (_scope, run) => {
            await run(tx);
            throw new Error('private persistence diagnostic');
        });
        await expect(sync()).rejects.toMatchObject(unknown);
        expect(db.create).toHaveBeenCalledTimes(1);
        expect(spies.order).toHaveBeenCalledTimes(1);
        db.lookup.mockResolvedValueOnce([row]);
        await expect(sync()).resolves.toEqual({ log: row, alreadySynced: true });
        expect(db.create).toHaveBeenCalledTimes(1);
        expect(spies.order).toHaveBeenCalledTimes(1);
    });

    it('preserves the read-only historical ledger and masks diagnostics even without an active adapter', async () => {
        const history = [
            { ...row, provider: 'quickbooks', externalId: 'legacy-1' }, { ...row, id: 'log-2' },
            { ...row, id: 'log-3', provider: 'xero', status: 'failed', syncedAt: null, externalId: null, errorMessage: 'private raw text' },
        ];
        db.history.mockResolvedValue(history);
        db.count.mockResolvedValue(history.length);
        const next = vi.fn();
        const json = vi.fn();
        const res = { set: vi.fn().mockReturnThis(), json } as unknown as Response;
        await withTenantContext(() => AccountingController.getSyncStatus({ query: {} } as Request, res, next));
        expect(next).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledTimes(1);
        expect(json.mock.calls[0][0].data.data).toMatchObject([
            { provider: 'quickbooks', externalId: 'legacy-1' }, { provider: 'mock', externalId },
            { provider: 'xero', status: 'failed', errorMessage: '同步失敗，請核對會計服務狀態。' },
        ]);
        expect(JSON.stringify(json.mock.calls)).not.toContain('private raw text');
        expect(db.tenant).not.toHaveBeenCalled();
        expect(db.create).not.toHaveBeenCalled();
    });
});
