import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shiftsApi } from '../api/shifts';
import { settlementsApi, storeDayApi } from '../api/settlements';
import { expensesApi } from '../api/expenses';
import { reportsApi } from '../api/reports';
import { dashboardApi } from '../api/dashboard';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));

const staffId = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const day = '2028-02-29';
const instant = day + 'T00:00:00.000Z';
const fingerprint = 'f'.repeat(64);
const once = { timeout: 15000, _retry: true };
const ok = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
const open = {
  id: 'shift', status: 'OPEN', staffId, openingCash: '0.0001', closingCash: null, openedAt: instant, closedAt: null,
  notes: null, staff: { id: staffId, fullName: 'Staff', email: 'private' }, tenantId: 'private',
};
const totals = {
  shiftId: 'shift', totalSales: -1.0001, totalOrders: 0, cashAmount: -1.0001,
  cardAmount: 0, linePayAmount: 0, otherAmount: 0,
};
const settlement = {
  ...totals, totalSales: '-1.0001', cashAmount: '-1.0001', id: 'settlement',
  date: instant, notes: null, confirmedAt: null, shift: open,
};
const ledger = {
  version: 2, storeId: 'here', date: day, page: 1, pageSize: 50, total: 0, events: [],
  paid: '0', refunded: '0', netCash: '0', unresolved: 0, fingerprint,
  changedAfterClose: false, closedId: null, closedAt: null,
};
beforeEach(() => { vi.resetAllMocks(); });

describe('admin register consumers using actual HTTP adapters', () => {
  it('matches shifts and rejects mismatched open and close commands, status codes, IDs and filters', async () => {
    const listed = { ...open, _count: { orders: 0, settlements: 0 } };
    http.get.mockResolvedValue(ok([listed]));
    const shifts = await shiftsApi.getAll({ status: 'OPEN' });
    expect(JSON.stringify(shifts)).not.toContain('private');
    await expect(shiftsApi.getAll({ status: 'CLOSED' })).rejects.toThrow();
    http.get.mockResolvedValue(ok({ ...open, orders: [], settlements: [settlement] }));
    await expect(shiftsApi.getById('shift')).resolves.toMatchObject({ data: { id: 'shift' } });
    await expect(shiftsApi.getById('other')).rejects.toThrow();
    const payload = { staffId, openingCash: 0.0001 };
    http.post.mockResolvedValueOnce(ok(open, 201)).mockResolvedValueOnce(ok(open))
      .mockResolvedValueOnce(ok({ ...open, staffId: other }, 201));
    await shiftsApi.create(payload);
    expect(http.post).toHaveBeenCalledWith('/shifts', payload, once);
    await expect(shiftsApi.create(payload)).rejects.toThrow();
    await expect(shiftsApi.create(payload)).rejects.toThrow();
    const closed = { ...open, status: 'CLOSED', closingCash: '4.1234', closedAt: instant };
    http.patch.mockResolvedValue(ok(closed));
    await shiftsApi.close('shift', { closingCash: 4.1234 });
    await expect(shiftsApi.close('shift', { closingCash: 4.1233 })).rejects.toThrow();
    await expect(shiftsApi.close('other', { closingCash: 4.1234 })).rejects.toThrow();
    http.delete.mockResolvedValueOnce(ok(null)).mockResolvedValueOnce(ok({}));
    await shiftsApi.delete('shift');
    await expect(shiftsApi.delete('shift')).rejects.toThrow();
    expect(http.delete).toHaveBeenCalledWith('/shifts/shift', once);
  });

  it('preserves signed settlements, validates echoed UTC date and amounts, and requires a confirmation timestamp', async () => {
    http.get.mockResolvedValue(ok([settlement]));
    const rows = await settlementsApi.getAll({ startDate: day, endDate: '2028-02-29T08:00:00+08:00' });
    expect(rows.data[0].totalSales).toBe('-1.0001');
    await expect(settlementsApi.getAll({ shiftId: 'other' })).rejects.toThrow();
    await expect(settlementsApi.getAll({ startDate: '2028-03-01' })).rejects.toThrow();
    http.get.mockResolvedValue(ok(settlement));
    await settlementsApi.getById('settlement');
    await expect(settlementsApi.getById('wrong')).rejects.toThrow();
    http.post.mockResolvedValue(ok(totals));
    expect((await settlementsApi.calculate('shift')).data).toEqual(totals);
    await expect(settlementsApi.calculate('other')).rejects.toThrow();

    http.post.mockResolvedValue(ok(settlement, 201));
    await settlementsApi.create({ ...totals, date: instant });
    await expect(settlementsApi.create({ ...totals, totalSales: -1, date: instant })).rejects.toThrow();
    await expect(settlementsApi.create({ ...totals, date: '2028-03-01T00:00:00Z' })).rejects.toThrow();
    http.post.mockResolvedValueOnce(ok(settlement)).mockResolvedValue(ok({ ...settlement, confirmedAt: instant }));
    await expect(settlementsApi.confirm('settlement')).rejects.toThrow();
    await expect(settlementsApi.confirm('other')).rejects.toThrow();
    await settlementsApi.confirm('settlement');
    expect(http.post).toHaveBeenLastCalledWith('/daily-settlements/settlement/confirm', undefined, once);
  });

  it('checks day, store, fingerprint, close ID and revision before accepting a store-day result', async () => {
    const closed = { ...ledger, closedId: staffId, closedAt: instant };
    http.get.mockResolvedValue(ok(ledger));
    await storeDayApi.read(day, 1);
    await expect(storeDayApi.read(day, 2)).rejects.toThrow();
    await expect(storeDayApi.read('2028-03-01', 1)).rejects.toThrow();
    http.post.mockResolvedValue(ok(closed));
    await storeDayApi.close(day, 'here', fingerprint);
    await expect(storeDayApi.close(day, 'elsewhere', fingerprint)).rejects.toThrow();
    await expect(storeDayApi.close(day, 'here', 'a'.repeat(64))).rejects.toThrow();
    http.post.mockResolvedValueOnce(ok(ledger));
    await expect(storeDayApi.close(day, 'here', fingerprint)).rejects.toThrow();
    http.get.mockResolvedValue(ok({
      closeId: staffId, fingerprint, entries: [], originalCashNet: '0', amendedCashNet: '0',
    }));
    await storeDayApi.history(day, staffId, fingerprint);
    await expect(storeDayApi.history(day, other, fingerprint)).rejects.toThrow();
    await expect(storeDayApi.history(day, staffId, 'a'.repeat(64))).rejects.toThrow();
    const body = { closeId: staffId, fingerprint, expectedRevision: 0, id: other,
      correctedCashNet: '-0.0001', reason: 'Correction', evidenceRef: '00001' };
    http.post.mockResolvedValueOnce(ok({ id: other, revision: 1 }));
    await storeDayApi.append(day, body);
    expect(http.post).toHaveBeenLastCalledWith('/daily-settlements/v2/store-days/' + day + '/corrections', body, once);
    for (const data of [{ id: staffId, revision: 1 }, { id: other, revision: 2 }, { id: other, revision: 1, version: 1 }]) {
      http.post.mockResolvedValueOnce(ok(data));
      await expect(storeDayApi.append(day, body)).rejects.toThrow();
    }
  });

  it('accepts only the requested expense page, checks four-place echoes and never refresh-replays writes', async () => {
    const input = { type: 'OTHER', amount: 3.0001, period: '2028-02' };
    const row = { ...input, amount: '3.0001', id: 'e', description: null, createdAt: instant, tenantId: 'private' };
    http.get.mockResolvedValue(ok({ page: 1, total: 1, limit: 50, data: [row] }));
    expect((await expensesApi.getExpenses()).data[0]).not.toHaveProperty('tenantId');
    await expect(expensesApi.getExpenses({ page: '2' })).rejects.toThrow();
    await expect(expensesApi.getExpenses({ period: '2028-01' })).rejects.toThrow();
    http.post.mockResolvedValueOnce(ok(row, 201)).mockRejectedValueOnce(new Error('Reply lost'));
    expect((await expensesApi.createExpense(input)).amount).toBe('3.0001');
    await expect(expensesApi.createExpense(input)).rejects.toThrow();
    expect(http.post).toHaveBeenCalledTimes(2);
    expect(http.post).toHaveBeenLastCalledWith('/expenses', input, once);
    http.put.mockResolvedValue(ok(row));
    await expensesApi.updateExpense('e', { amount: 3.0001 });
    await expect(expensesApi.updateExpense('e', { amount: 3 })).rejects.toThrow();
    await expect(expensesApi.updateExpense('other', { amount: 3.0001 })).rejects.toThrow();
    http.delete.mockResolvedValueOnce(ok({ message: 'Expense deleted successfully' })).mockResolvedValueOnce(ok({ message: 'unknown' }));
    await expensesApi.deleteExpense('e');
    await expect(expensesApi.deleteExpense('e')).rejects.toThrow();
    expect(http.delete).toHaveBeenLastCalledWith('/expenses/e', once);
  });

  it('blocks ungranted interactions, strips personal details, and distinguishes null rates from zero', async () => {
    const kpis = {
      customers: { total: 0, newThisMonth: 0 }, revenue: { totalLifetime: 0 },
      inventory: { totalProducts: 0, lowStockCount: 0, lowStockItems: [] },
      suppliers: { avgDeliveryReliability: null, avgDefectRate: 0 }, interactionsReadable: true,
      recentInteractions: [{ id: 'i', type: 'STORE_VISIT', content: null, interactedAt: instant,
        customer: { name: null, phone: 'private', lineUserId: 'private' } }],
    };
    http.get.mockResolvedValueOnce(ok(kpis)).mockResolvedValueOnce(ok({ ...kpis, interactionsReadable: false }));
    const data = await dashboardApi.getKPIs(true);
    expect(data.suppliers).toEqual(kpis.suppliers);
    expect(data.recentInteractions[0].customer).toEqual({ name: null });
    await expect(dashboardApi.getKPIs()).rejects.toThrow();
    const { interactionsReadable, ...old } = kpis;
    expect(interactionsReadable).toBe(true);
    http.get.mockResolvedValueOnce(ok(old)).mockResolvedValueOnce(ok(kpis))
      .mockResolvedValueOnce(ok({ ...old, schemaVersion: 1 }));
    expect(await dashboardApi.getKPIs(true)).toMatchObject({ interactionsReadable: false, recentInteractions: [] });
    expect(await dashboardApi.getKPIs(false)).toMatchObject({ interactionsReadable: false, recentInteractions: [] });
    await expect(dashboardApi.getKPIs(true)).rejects.toThrow();
  });

  it('checks month, sequence, ranking, envelope version and success, leaving estimate numbers untouched', async () => {
    const period = '2028-01';
    const margin = { period, products: [], summary: { totalRevenue: 9, totalCogs: 10, totalMargin: -1, totalMarginPct: -11.11 } };
    const cash = { period, beginningCash: 1, operatingInflows: 2, operatingOutflows: 3, investingOutflows: 0,
      netCashFlow: -1, endingCash: 0, financingCashFlow: 0, expensesBreakdown: [] };
    http.get.mockResolvedValue(ok({ ...margin, costEvidence: 'private' }));
    expect(await reportsApi.getMarginAnalysis(period)).toEqual(margin);
    await expect(reportsApi.getMarginAnalysis('2028-02')).rejects.toThrow();
    http.get.mockResolvedValueOnce({ status: 200, data: { success: true, schemaVersion: 2, data: margin } })
      .mockResolvedValueOnce({ status: 200, data: { success: false, data: margin } })
      .mockResolvedValueOnce(ok(margin, 202));
    for (let i = 0; i < 3; i++) await expect(reportsApi.getMarginAnalysis(period)).rejects.toThrow();
    http.get.mockResolvedValue(ok(cash));
    expect(await reportsApi.getCashFlowStatement(period)).toEqual(cash);
    await expect(reportsApi.getCashFlowStatement('2027-12')).rejects.toThrow();
    http.get.mockResolvedValue(ok([{ ...cash, period: '2027-12' }, cash]));
    await reportsApi.getCashFlowTrend(period);
    await expect(reportsApi.getCashFlowTrend('2027-12')).rejects.toThrow();
    const point = { period, revenue: 0, margin: 0, marginPct: 0 };
    http.get.mockResolvedValueOnce(ok([point])).mockResolvedValueOnce(ok([point, point]));
    await reportsApi.getMarginTrend(period);
    await expect(reportsApi.getMarginTrend(period)).rejects.toThrow();
    const product = { id: '1', sku: 'sku', name: 'A', categoryName: 'B', revenue: 10, quantity: 1, margin: 1, marginPct: 10 };
    http.get.mockResolvedValue(ok({ period, categories: [], topProducts: [product, { ...product, id: '2', revenue: 5, quantity: 2 }] }));
    await reportsApi.getSalesRanking(period);
    await expect(reportsApi.getSalesRanking(period, 'quantity')).rejects.toThrow();
    await expect(reportsApi.getSalesRanking(period, 'revenue', 1)).rejects.toThrow();
  });
});
