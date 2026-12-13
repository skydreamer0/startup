import { beforeEach, expect, it, vi } from 'vitest';
import { crmApi } from './crm';
import { accountingApi } from './accounting';
import { lineApi } from './line';
import { dashboardApi } from './dashboard';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('./client', () => ({ default: api }));
const now = '2026-02-01T08:00:00.000Z';
const customer = { tenantId: 'store', id: 'legacy', name: 'Fixture', phone: 'WALK_IN', lineUid: 'original',
    gender: null, birthday: null, createdAt: now, updatedAt: now, lastInteractionDate: now, lastPurchaseDate: null,
    totalSpent: 0, purchaseCount: 0, lineUserId: 'hidden-delivery-id' };
const detail = { ...customer, tags: [], interactions: [] };
const ok = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
const broadcast = { id: 'b1', tenantId: 'store', createdBy: 'operator', title: 'title', content: 'body',
    targetSegment: 'all', createdAt: now, sentAt: now, status: 'partial', sentCount: 2 };
const sync = { id: 's1', provider: 'mock', entityType: 'order', entityId: 'order',
    status: 'synced', createdAt: now, syncedAt: now, externalId: 'MOCK-8ad37dba-1a5f-429e-bd2d-860fed97358d', errorMessage: null };

beforeEach(() => { vi.resetAllMocks(); });

it('accepts an untagged legacy customer page without caching a provider delivery ID', async () => {
    const page = { total: 1, page: 1, limit: 20, data: [customer] };
    api.get.mockResolvedValueOnce(ok(page)).mockResolvedValueOnce(ok(detail));
    const output = await crmApi.getCustomers({ type: '', hasLine: '' });
    expect(output.data[0]).toMatchObject({ tenantId: 'store', name: 'Fixture', phone: 'WALK_IN', lineUid: 'original' });
    expect(JSON.stringify(output)).not.toContain('hidden-delivery-id');
    expect((await crmApi.getCustomerById(customer.id)).interactions).toEqual([]);
    api.get.mockResolvedValueOnce(ok(detail)).mockResolvedValueOnce({ status: 200, data: { ...ok(page).data, version: 2 } });
    await expect(crmApi.getCustomerById('other')).rejects.toThrow();
    await expect(crmApi.getCustomers()).rejects.toThrow();
    await expect(crmApi.getCustomers({ hasLine: 'yes' })).rejects.toThrow();
    expect(api.get).toHaveBeenCalledTimes(4);
});

it('requires a matching interaction and a confirmed 201, without automatic POST replay', async () => {
    const body = { type: 'PHONE_CALL', content: 'fixture' };
    const row = { ...body, id: 'interaction', tenantId: 'store', customerId: customer.id, interactedAt: now, createdAt: now };
    api.post.mockResolvedValueOnce(ok(row, 201)).mockResolvedValueOnce(ok(row, 202))
        .mockResolvedValueOnce(ok({ ...row, customerId: 'wrong' }, 201));
    expect(await crmApi.addInteraction(customer.id, body)).toEqual(row);
    expect(api.post).toHaveBeenCalledWith('/crm/customers/legacy/interactions', body, { _retry: true, timeout: 15000 });
    await expect(crmApi.addInteraction(customer.id, body)).rejects.toThrow();
    await expect(crmApi.addInteraction(customer.id, body)).rejects.toThrow();
    await expect(crmApi.addInteraction(customer.id, { type: 'unknown' })).rejects.toThrow();
    expect(api.post).toHaveBeenCalledTimes(3);
});

it('does not turn an unknown or different broadcast into the author’s result', async () => {
    const body = { segment: 'all' as const, title: 'title', content: 'body' };
    api.get.mockResolvedValueOnce(ok({ total: 1, page: 1, limit: 20, data: [broadcast] }));
    expect((await lineApi.listBroadcasts()).data).toEqual([broadcast]);
    api.post.mockResolvedValueOnce(ok(broadcast, 201)).mockResolvedValueOnce(ok({ ...broadcast, status: 'unknown' }, 201))
        .mockResolvedValueOnce(ok({ ...broadcast, targetSegment: 'vip' }, 201));
    expect((await lineApi.broadcast(body)).status).toBe('partial');
    expect(api.post).toHaveBeenCalledWith('/line/broadcast', body, { _retry: true, timeout: 15000 });
    await expect(lineApi.broadcast(body)).rejects.toThrow();
    await expect(lineApi.broadcast(body)).rejects.toThrow();
    expect(api.post).toHaveBeenCalledTimes(3);
});

it('binds accounting results to the correct object and masks historical errors', async () => {
    const failed = { ...sync, externalId: null, syncedAt: null, status: 'failed', errorMessage: 'provider-specific-raw' };
    api.get.mockResolvedValueOnce(ok({ name: 'mock', configured: true, settings: 'private' }))
        .mockResolvedValueOnce(ok({ page: 1, limit: 50, total: 1, data: [failed] }));
    expect(await accountingApi.getProviderInfo()).toEqual({ name: 'mock', configured: true, simulationVerified: false });
    const logs = await accountingApi.getSyncStatus({ status: 'failed' });
    expect(logs.data[0].status).toBe('failed');
    expect(JSON.stringify(logs)).not.toContain('provider-specific-raw');
    api.post.mockResolvedValue(ok({ log: sync, alreadySynced: true }));
    expect((await accountingApi.syncOrder('order')).alreadySynced).toBe(true);
    expect(api.post).toHaveBeenCalledWith('/accounting/simulations',
        { entityType: 'order', entityId: 'order' }, { _retry: true, timeout: 15000 });
    await expect(accountingApi.syncOrder('other')).rejects.toThrow();
    await expect(accountingApi.syncExpense('order')).rejects.toThrow();
    await expect(accountingApi.syncExpense('../invalid')).rejects.toThrow();
    expect(api.post).toHaveBeenCalledTimes(3);
});

it('requires one matching provider response header and an explicitly configured mock', async () => {
    const old = ok({ name: 'mock', configured: true, simulationVerified: true });
    for (const headers of [
        undefined, {}, { 'x-pharmacy-simulation': 1 }, { 'x-pharmacy-simulation': '2' },
        { 'x-pharmacy-simulation': '1, 1' }, { 'X-Pharmacy-Simulation': '1', 'x-pharmacy-simulation': '1' },
    ]) {
        api.get.mockResolvedValueOnce({ ...old, headers });
        expect((await accountingApi.getProviderInfo()).simulationVerified).toBe(false);
    }
    const headers = { 'X-Pharmacy-Simulation': '1' };
    for (const name of ['mock', 'quickbooks', 'xero']) {
        api.get.mockResolvedValueOnce({ ...ok({ name, configured: false }), headers });
        expect((await accountingApi.getProviderInfo()).simulationVerified).toBe(false);
    }
    api.get.mockResolvedValueOnce({ ...old, headers });
    expect((await accountingApi.getProviderInfo()).simulationVerified).toBe(true);
    expect(api.get).toHaveBeenLastCalledWith('/accounting/provider', { headers: { 'Cache-Control': 'no-store' } });
    expect(api.post).not.toHaveBeenCalled();
});

it('sends an expense only to the simulation endpoint, never a fallback writer', async () => {
    const log = { ...sync, entityType: 'expense', entityId: 'expense' };
    api.post.mockResolvedValueOnce(ok({ log, alreadySynced: false })).mockRejectedValueOnce({ response: { status: 404 } });
    expect(await accountingApi.syncExpense('expense')).toEqual({ log, alreadySynced: false });
    await expect(accountingApi.syncExpense('old')).rejects.toMatchObject({ response: { status: 404 } });
    expect(api.post.mock.calls).toEqual(['expense', 'old'].map(entityId => [
        '/accounting/simulations', { entityType: 'expense', entityId }, { _retry: true, timeout: 15000 },
    ]));
});

it('checks KPI periods, six-month ordering, the full heatmap and forecast bounds with original numeric types', async () => {
    const summary = { totalCustomers: 1, repeatCustomers: 1, repurchaseRate: 100, averageLTV: 10,
        totalRevenue: 10, churnRate90d: 0, atRiskCustomers: 0 };
    const kpi = { gross_margin_pct: 20, cac_twd: 1.1, aov_twd: 23.10, ccc_days: 22, ltv_twd: 10, bonus_gate_pass: false };
    const snapshot = { ...kpi, periodStart: '2026-01-31T16:00:00.000Z', periodEnd: '2026-02-28T15:59:59.999Z' };
    const points = ['2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02'].map(period => ({ ...kpi, period }));
    const cell = { weekday: 0, hour: 0, orderCount: 0, revenue: 0 };
    const bonus = { period: '2026-02', grossMarginPct: -3, grossMarginPass: false, cccDays: 22,
        cccPass: true, gatePass: false, estimatedBonusPool: 0, totalRevenue: 3 };
    const item = { productId: 'p', name: 'p', sku: 'sku', stockQuantity: 0, safetyStock: 0,
        dailySalesVelocity: 0, estimatedDaysUntilStockout: null, urgency: 'THIS_WEEK' };
    api.get.mockResolvedValueOnce(ok(summary)).mockResolvedValueOnce(ok(snapshot)).mockResolvedValueOnce(ok(points))
        .mockResolvedValueOnce(ok([cell])).mockResolvedValueOnce(ok(bonus)).mockResolvedValueOnce(ok([item, { ...item, productId: 'q' }]));
    expect(await dashboardApi.getCrmMetrics()).toEqual(summary);
    expect(await dashboardApi.getAnalyticsKpis('2026-02')).toEqual(snapshot);
    await expect(dashboardApi.getAnalyticsTrends('2026-03')).rejects.toThrow();
    await expect(dashboardApi.getHeatmap('2026-02')).rejects.toThrow();
    await expect(dashboardApi.getBonusGate('2026-03')).rejects.toThrow();
    await expect(dashboardApi.getReorderForecast(1)).rejects.toThrow();
    await expect(dashboardApi.getReorderForecast(1.1)).rejects.toThrow();
    expect(api.get).toHaveBeenCalledTimes(6);
});

it('keeps old accounting records readable without treating them as new mock acknowledgements', async () => {
    const old = { ...sync, provider: 'quickbooks', externalId: 'legacy' };
    api.get.mockResolvedValueOnce(ok({ page: 1, limit: 50, total: 1, data: [old] }));
    expect((await accountingApi.getSyncStatus({})).data[0].provider).toBe('quickbooks');
    for (const log of [old, { ...sync, externalId: 'MOCK-legacy' }, { ...sync, provider: 'xero' }]) {
        api.post.mockResolvedValueOnce(ok({ log, alreadySynced: true }));
        await expect(accountingApi.syncOrder('order')).rejects.toThrow();
    }
    api.get.mockResolvedValueOnce(ok({ name: 'quickbooks', configured: true }));
    await expect(accountingApi.getProviderInfo()).rejects.toThrow();
});

it('requires the full Taipei month from the explicit monthly KPI reader', async () => {
    const row = { gross_margin_pct: 28, cac_twd: 1, aov_twd: 2, ccc_days: 22, ltv_twd: 1, bonus_gate_pass: false };
    for (const [periodStart, periodEnd] of [
        ['2028-02-01T00:00:00Z', '2028-02-29T23:59:59.999Z'],
        ['2028-02-10T00:00:00Z', '2028-02-11T00:00:00Z'],
        ['2028-01-31T16:00:00Z', '2028-02-29T16:00:00Z'],
    ]) {
        api.get.mockResolvedValueOnce(ok({ ...row, periodStart, periodEnd }));
        await expect(dashboardApi.getAnalyticsKpis('2028-02')).rejects.toThrow();
    }
    api.get.mockResolvedValueOnce(ok({ ...row, periodStart: '2028-02-01T00:00:00+08:00', periodEnd: '2028-02-29T23:59:59.999+08:00' }));
    expect((await dashboardApi.getAnalyticsKpis('2028-02')).gross_margin_pct).toBe(28);
});
