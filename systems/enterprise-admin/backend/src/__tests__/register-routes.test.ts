// Real admin routers, validation, permission middleware, DTO projection and
// dashboard selectors. Authentication, plan, persistence and posting are synthetic.
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import shifts from '../modules/shifts/shifts.routes';
import settlements from '../modules/daily-settlements/daily-settlements.routes';
import dashboard from '../modules/dashboard/dashboard.routes';
import expenses from '../modules/expenses/expenses.routes';
import reports from '../modules/reports/reports.routes';

const mock = vi.hoisted(() => ({
  permissions: [] as string[], shifts: vi.fn(), create: vi.fn(), calculate: vi.fn(), confirm: vi.fn(),
  day: vi.fn(), corrections: vi.fn(), interactions: vi.fn(), expenses: vi.fn(), saveExpense: vi.fn(),
  updateExpense: vi.fn(), margin: vi.fn(), trend: vi.fn(), ranking: vi.fn(),
}));
vi.mock('../middleware/auth.middleware', () => ({
  authMiddleware(req: Request, _res: Response, next: NextFunction) {
    req.user = { userId: 'actor', email: 'synthetic@example.test', permissions: mock.permissions };
    next();
  },
}));
vi.mock('../middleware/plan.middleware', () => ({
  requirePlan: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));
vi.mock('../platform/access/request-context', () => ({ requireRequestScope: () => ({ actorId: 'actor' }) }));
vi.mock('../lib/tenant.context', () => ({ requireTenantId: () => 'local' }));
vi.mock('../lib/prisma', () => ({ prisma: {
  customer: { count: async () => 0, aggregate: async () => ({ _sum: { totalSpent: null } }) },
  product: { findMany: async () => [] },
  supplier: { aggregate: async () => ({ _avg: { deliveryReliability: null, defectRate: null } }) },
  interaction: { findMany: mock.interactions },
} }));
vi.mock('../modules/shifts/shifts.service', () => ({
  ShiftService: { getAll: mock.shifts, create: mock.create },
}));
vi.mock('../modules/daily-settlements/daily-settlements.service', () => ({
  DailySettlementService: { calculate: mock.calculate, confirm: mock.confirm },
}));
vi.mock('../modules/daily-settlements/store-day-ledger', () => ({
  readStoreDay: mock.day, closeStoreDay: mock.day,
}));
vi.mock('../modules/daily-settlements/close-corrections', async () => ({
  closeCorrections: mock.corrections, correction: (await import('../kernel/v1/register.generated')).correctionBody,
}));
vi.mock('../modules/expenses/expenses.service', () => ({
  ExpensesService: { getExpenses: mock.expenses, createExpense: mock.saveExpense, updateExpense: mock.updateExpense },
}));
vi.mock('../modules/reports/margin.service', () => ({
  MarginService: { getMarginByProduct: mock.margin, getMarginTrend: mock.trend },
}));
vi.mock('../modules/reports/cashflow.service', () => ({
  CashFlowService: { getCashFlowTrend: mock.trend },
}));
vi.mock('../modules/reports/sales-ranking.service', () => ({
  SalesRankingService: { getTopProducts: mock.ranking, getCategoryBreakdown: async () => [] },
}));

const app = express();
app.use(express.json());
app.use('/shifts', shifts);
app.use('/daily-settlements', settlements);
app.use('/dashboard', dashboard);
app.use('/expenses', expenses);
app.use('/reports', reports);
const api = request(app);
const when = new Date('2028-02-29T00:00:00Z');
const staffId = '11111111-1111-4111-8111-111111111111';
const fingerprint = 'a'.repeat(64);
const dayPath = '/daily-settlements/v2/store-days/2028-02-29';
beforeEach(() => {
  vi.resetAllMocks();
  mock.permissions = ['read:shifts', 'manage:shifts', 'read:reports', 'manage:reports', 'read:dashboard'];
});

describe('admin register HTTP routing', () => {
  it('checks authorization before input and never queries CRM when only dashboard access is present', async () => {
    mock.permissions = [];
    await api.post('/shifts').send({ staffId: 'bad' }).expect(403);
    await api.get('/reports/margin?period=bad').expect(403);
    await api.get('/dashboard/kpis').expect(403);
    await api.put('/expenses/row').send({ tenantId: 'bad' }).expect(403);
    await api.get(dayPath + '/corrections').expect(403);
    mock.permissions = ['read:dashboard'];
    const denied = await api.get('/dashboard/kpis').expect(200);
    expect(denied.body.data).toMatchObject({ recentInteractions: [], interactionsReadable: false });
    expect(mock.interactions).not.toHaveBeenCalled();

    mock.permissions.push('read:crm');
    mock.interactions.mockResolvedValue([{
      id: 'i', type: 'PHONE_CALL', content: null, interactedAt: when, tenantId: 'hidden',
      customer: { name: 'Customer', phone: 'hidden', lineUserId: 'hidden' },
    }]);
    const granted = await api.get('/dashboard/kpis').expect(200);
    expect(granted.body.data.interactionsReadable).toBe(true);
    expect(granted.body.data.recentInteractions[0].customer).toEqual({ name: 'Customer' });
    expect(granted.text).not.toContain('hidden');
    expect(mock.interactions).toHaveBeenCalledWith(expect.objectContaining({
      where: { customer: { tenantId: 'local' } },
      select: expect.objectContaining({ customer: { select: { name: true } } }),
    }));
  });

  it('rejects duplicate queries, out-of-range dates and tenant overrides before work', async () => {
    for (const path of [
      '/shifts?status=OPEN&status=OPEN', '/daily-settlements?shiftId=s&shiftId=other',
      '/daily-settlements?startDate=2027-02-29', dayPath + '?page=1&page=2',
      '/dashboard/kpis?tenantId=foreign', '/expenses?page=1&limit=10x',
      '/reports/margin?period=2028-02&period=2028-03', '/reports/margin/trend?to=2028-13',
      '/reports/cashflow/trend?to=2028-12&to=2028-12',
      '/reports/sales-ranking?period=2028-01&sort=bogus', '/reports/sales-ranking?period=2028-02&limit=2.5',
    ]) {
      const res = await api.get(path).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.text).not.toContain('foreign');
    }
    await api.post('/shifts').send({ staffId, openingCash: 0.00001 }).expect(400);
    await api.post('/daily-settlements/row/confirm').send({ confirmedAt: when }).expect(400);
    await api.put('/expenses/row').send({ tenantId: 'hidden', amount: 10 }).expect(400);
    await api.post(dayPath + '/corrections').send({ id: staffId, correctedCashNet: '0.00001' }).expect(400);
    for (const spy of [mock.shifts, mock.create, mock.confirm, mock.day, mock.corrections, mock.interactions,
      mock.expenses, mock.updateExpense, mock.margin, mock.trend, mock.ranking]) expect(spy).not.toHaveBeenCalled();
  });

  it('projects a real Decimal and Date through the shift list and create envelopes', async () => {
    const row = {
      id: 'shift', tenantId: 'hidden', storeId: 'hidden', staffId, status: 'OPEN', openedAt: when,
      closedAt: null, openingCash: new Prisma.Decimal('0.0001'), closingCash: null, notes: null,
      staff: { id: staffId, fullName: 'Staff', email: 'hidden' },
    };
    mock.shifts.mockResolvedValue([{ ...row, _count: { orders: 1, settlements: 0 } }]);
    mock.create.mockResolvedValue(row);
    const list = await api.get('/shifts?status=OPEN').expect(200);
    const saved = await api.post('/shifts').send({ staffId, openingCash: 0.0001 }).expect(201);
    expect(mock.shifts).toHaveBeenCalledWith({ status: 'OPEN' });
    for (const data of [list.body.data[0], saved.body.data]) {
      expect(data).toMatchObject({ openingCash: '0.0001', openedAt: when.toISOString() });
      expect(JSON.stringify(data)).not.toContain('hidden');
    }
  });

  it('retains signed settlement numbers, audit provenance and no internal audit payload', async () => {
    const totals = {
      shiftId: 'shift', totalOrders: 0, totalSales: -0.0001, cashAmount: -0.0001,
      cardAmount: 0, linePayAmount: 0, otherAmount: 0,
    };
    mock.calculate.mockResolvedValue({ ...totals, internal: 'hidden' });
    const calc = await api.post('/daily-settlements/calculate').send({ shiftId: 'shift' }).expect(200);
    expect(calc.body.data).toEqual(totals);
    mock.corrections.mockResolvedValue({
      closeId: staffId, fingerprint, originalCashNet: '-0.0001', amendedCashNet: '-0.0002',
      entries: [{ id: staffId, userId: 'actor', oldValue: '-0.0001', reason: 'Correction', createdAt: when,
        commandId: 'hidden', newValue: 'hidden',
        version: { revision: 1, cashNet: '-0.0002', evidenceRef: '0001', policyId: 'hidden', sourceFingerprint: 'hidden' } }],
    });
    const history = await api.get(dayPath + '/corrections').expect(200);
    expect(history.text).not.toContain('hidden');
    expect(history.body.data.entries[0].version).toEqual({ revision: 1, cashNet: '-0.0002', evidenceRef: '0001' });
    expect(history.headers['cache-control']).toBe('no-store');
  });

  it('keeps expense decimal text and defaults sales ranking to ten by revenue', async () => {
    const input = { type: 'OTHER', amount: 3.0001, period: '2028-02' };
    mock.saveExpense.mockResolvedValue({
      ...input, amount: new Prisma.Decimal(input.amount), id: 'e', description: null, tenantId: 'hidden', createdAt: when,
    });
    const expense = await api.post('/expenses').send(input).expect(201);
    expect(expense.body.data.amount).toBe('3.0001');
    expect(expense.text).not.toContain('hidden');
    mock.ranking.mockResolvedValue([]);
    const ranking = await api.get('/reports/sales-ranking?period=2028-02').expect(200);
    expect(ranking.body.data).toEqual({ period: '2028-02', topProducts: [], categories: [] });
    expect(mock.ranking).toHaveBeenCalledWith('2028-02', 10, 'revenue');
  });
});
