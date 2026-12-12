import { beforeEach, expect, it, vi } from 'vitest';
import { CrmAnalyticsService } from './crm-analytics.service';
import { OperationsAnalyticsService } from './operations-analytics.service';

const db = vi.hoisted(() => ({ customers: vi.fn(), lines: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: {
    customer: { findMany: db.customers }, orderItem: { findMany: db.lines },
} }));
vi.mock('../../lib/tenant.context', () => ({ requireTenantId: () => 'current' }));
beforeEach(() => { vi.resetAllMocks(); });

it.each([false, true])('selects and returns contact fields only for read:crm = %s', async granted => {
    // Deliberately return the same row even when the select requests no contacts.
    db.customers.mockResolvedValue([{
        id: 'c1', name: 'Fixture', phone: 'QA', totalSpent: 32, purchaseCount: 2,
        lastPurchaseDate: new Date('2025-02-28'),
        orders: [{ createdAt: new Date('2025-02-25') }, { createdAt: new Date('2025-02-28') }],
    }]);
    const rfm = await CrmAnalyticsService.getRfmSegmentation(granted);
    const churn = await CrmAnalyticsService.getChurnRisk(granted);
    for (const [query] of db.customers.mock.calls) {
        expect(query).toMatchObject({
            where: { tenantId: 'current' }, orderBy: { id: 'asc' }, select: { name: granted, phone: granted },
        });
    }
    expect(db.customers.mock.calls[1][0].select.orders).toMatchObject({
        where: { tenantId: 'current', status: 'completed' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(rfm.customers[0]).toMatchObject({ id: 'c1', monetary: 32, frequency: 2 });
    expect(churn[0]).toMatchObject({ id: 'c1', avgIntervalDays: 3, purchaseCount: 2 });
    for (const row of [rfm.customers[0], churn[0]]) {
        expect(row.name).toBe(granted ? 'Fixture' : null);
        expect(row.phone).toBe(granted ? 'QA' : null);
    }
});

it('requires the same tenant for a KPI line, its order and the product used for the existing estimate', async () => {
    db.lines.mockResolvedValue([{ quantity: 3, unitPrice: 4, product: { costPrice: 2 } }]);
    const value = await OperationsAnalyticsService.getGrossMarginPct(new Date('2026-01-01'), new Date('2026-01-31'));
    expect(value).toBe(50);
    expect(db.lines.mock.calls[0][0]).toMatchObject({
        where: { tenantId: 'current', order: { tenantId: 'current', status: 'completed' }, product: { tenantId: 'current' } },
        select: { quantity: true, unitPrice: true, product: { select: { costPrice: true } } },
    });
});
