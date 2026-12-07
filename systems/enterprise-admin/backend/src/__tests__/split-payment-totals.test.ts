import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/prisma', () => ({
  prisma: { shift: { findFirst: vi.fn() }, order: { findMany: vi.fn() },
    refundFact: { findFirst: vi.fn(), groupBy: vi.fn() },
    $transaction: (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma) },
}));
vi.mock('../lib/tenant.context', () => ({ requireTenantId: () => 'tenant-1' }));

import { prisma } from '../lib/prisma';
import { ShiftService } from '../modules/shifts/shifts.service';
import { DailySettlementService } from '../modules/daily-settlements/daily-settlements.service';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.refundFact.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.refundFact.groupBy).mockResolvedValue([]);
});

describe('split-payment readers (mocked persistence)', () => {
  it('daily settlement reads the stored 60 cash + 40 card rather than the primary method', async () => {
    vi.mocked(prisma.shift.findFirst).mockResolvedValue({ id: 'shift-1' } as never);
    vi.mocked(prisma.order.findMany).mockResolvedValue([{
      status: 'completed', totalAmount: 100, paymentMethod: 'CASH',
      payments: [{ method: 'CASH', amount: 60 }, { method: 'CARD', amount: 40 }],
    }] as never);
    expect(await DailySettlementService.calculate('shift-1')).toEqual({
      shiftId: 'shift-1', totalOrders: 1, totalSales: 100,
      cashAmount: 60, cardAmount: 40, linePayAmount: 0, otherAmount: 0,
    });
  });
});

it('shift report reads the same stored split and expected cash intake', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({
    id: 'shift-1', staff: { fullName: 'Staff' }, openingCash: 200,
    orders: [{ status: 'completed', totalAmount: 100, discountAmount: 0,
      paymentMethod: 'CASH', payments: [{ method: 'CASH', amount: 60 }, { method: 'CARD', amount: 40 }] }],
  } as never);
  expect(await ShiftService.getReport('shift-1')).toMatchObject({
    orderCount: 1, grossSales: 100, netTotal: 100,
    paymentBreakdown: { CASH: 60, CARD: 40 }, cashBalance: 260,
  });
});

it('daily keeps its paid cohort and uses actual tender for non-completed orders', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({ id: 'shift-1' } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue(['pending'].map(status => ({
    status, totalAmount: 100, paymentMethod: 'CASH',
    payments: [{ method: 'CASH', amount: 60 }, { method: 'CARD', amount: 40 }],
  })) as never);
  expect(await DailySettlementService.calculate('shift-1')).toMatchObject({
    totalOrders: 1, totalSales: 100, cashAmount: 60, cardAmount: 40,
  });
  expect(prisma.order.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { tenantId: 'tenant-1', shiftId: 'shift-1', OR: [{ status: 'refunded' }, { paymentStatus: 'paid' }, { status: 'completed', paymentStatus: { in: ['partially_refunded', 'refunded'] } }] },
    select: expect.objectContaining({ payments: { where: { tenantId: 'tenant-1' }, select: { method: true, amount: true } } }),
  }));
});

it('a legacy card payment is not proof that cash was paid back', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({
    id: 'shift-1', staff: { fullName: 'Staff' }, openingCash: 200,
    orders: [
      { status: 'completed', totalAmount: 100, discountAmount: 0, paymentMethod: 'CASH', payments: [] },
      { status: 'refunded', totalAmount: 80, discountAmount: 0, paymentMethod: 'CARD', payments: [{ method: 'CARD', amount: 80 }] },
    ],
  } as never);
  await expect(ShiftService.getReport('shift-1')).rejects.toMatchObject({ errorCode: 'UNRECONCILED_LEGACY_REFUND' });
  expect(prisma.shift.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'shift-1', tenantId: 'tenant-1' },
    include: expect.objectContaining({ orders: expect.objectContaining({
      where: { tenantId: 'tenant-1', OR: [{ status: 'refunded' }, { paymentStatus: 'paid' }, { status: 'completed', paymentStatus: { in: ['partially_refunded', 'refunded'] } }] },
      select: expect.objectContaining({ payments: { where: { tenantId: 'tenant-1' }, select: { method: true, amount: true } } }),
    }) }),
  }));
});

it('daily groups TRANSFER and unknown methods into its unchanged other bucket', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({ id: 'shift-1' } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue([{
    status: 'completed', totalAmount: 100, paymentMethod: 'CASH', payments: [
      { method: 'CASH', amount: 10 }, { method: 'CARD', amount: 20 },
      { method: 'LINE_PAY', amount: 30 }, { method: 'TRANSFER', amount: 15 }, { method: 'OTHER', amount: 25 },
    ],
  }] as never);
  expect(await DailySettlementService.calculate('shift-1')).toMatchObject({
    totalSales: 100, cashAmount: 10, cardAmount: 20, linePayAmount: 30, otherAmount: 40,
  });
});

it('daily combines stored TRANSFER0.1 and OTHER0.2 before the numeric API boundary', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({ id: 'shift-1' } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue([{
    status: 'completed', totalAmount: '0.3', paymentMethod: 'TRANSFER',
    payments: [{ method: 'TRANSFER', amount: '0.1' }, { method: 'OTHER', amount: '0.2' }],
  }] as never);
  expect(await DailySettlementService.calculate('shift-1')).toMatchObject({ totalSales: 0.3, otherAmount: 0.3 });
});

it('daily adds separate persisted 0.1 and 0.2 order totals to numeric 0.3', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({ id: 'shift-1' } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue(['0.1', '0.2'].map(amount => ({
    status: 'completed', totalAmount: new Prisma.Decimal(amount), paymentMethod: 'CARD',
    payments: [{ method: 'CASH', amount: new Prisma.Decimal(amount) }],
  })) as never);
  expect(await DailySettlementService.calculate('shift-1')).toEqual({
    shiftId: 'shift-1', totalOrders: 2, totalSales: 0.3,
    cashAmount: 0.3, cardAmount: 0, linePayAmount: 0, otherAmount: 0,
  });
});

it('shift sums decimal tender and subtracts only the posted decimal payout', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({
    id: 'shift-1', staff: { fullName: 'Staff' }, openingCash: 0,
    orders: [
      ...['0.1', '0.2'].map(amount => ({
        status: 'completed', totalAmount: new Prisma.Decimal(amount), discountAmount: 0,
        paymentMethod: 'CASH', payments: [{ method: 'CASH', amount: new Prisma.Decimal(amount) }],
      })),
    ],
  } as never);
  vi.mocked(prisma.refundFact.groupBy).mockResolvedValue([{ method: 'CASH',
    commandId:'one-command', _sum: { amount: new Prisma.Decimal('0.4') } }] as never);
  expect(await ShiftService.getReport('shift-1')).toMatchObject({
    orderCount: 2, refundCount: 1, grossSales: 0.3, refundTotal: 0.4,
    netTotal: -0.1, discountTotal: 0,
    paymentBreakdown: { CASH: -0.1 }, cashBalance: -0.1,
  });
});

it('empty daily and shift cohorts retain numeric zero totals and counts', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({
    id: 'shift-1', staff: { fullName: 'Staff' }, openingCash: 0, orders: [],
  } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue([]);
  expect(await DailySettlementService.calculate('shift-1')).toMatchObject({ totalOrders: 0, totalSales: 0 });
  expect(await ShiftService.getReport('shift-1')).toMatchObject({ orderCount: 0, grossSales: 0, netTotal: 0 });
});

it('both readers refuse to infer a payout, method or date from a legacy refunded flag', async () => {
  // This is a known-gap fixture, not a refund oracle. The persisted order retains
  // paid status; no refund event/date/method exists to resolve the two readers.
  const order = {
    status: 'refunded', paymentStatus: 'paid', totalAmount: new Prisma.Decimal(100),
    discountAmount: 0, paymentMethod: 'CASH',
    payments: [{ method: 'CASH', amount: 60 }, { method: 'CARD', amount: 40 }],
  };
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({
    id: 'shift-1', staff: { fullName: 'Staff' }, openingCash: 200, orders: [order],
  } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue([order] as never);

  await expect(DailySettlementService.calculate('shift-1')).rejects.toMatchObject({ errorCode: 'UNRECONCILED_LEGACY_REFUND' });
  await expect(ShiftService.getReport('shift-1')).rejects.toMatchObject({ errorCode: 'UNRECONCILED_LEGACY_REFUND' });
});

it('does not turn an unattributed payout in the same store and period into a zero refund', async () => {
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({ id: 'shift-1', storeId: 'store-1', openedAt: new Date(0),
    closedAt: null, staff: { fullName: 'Staff' }, openingCash: 0, orders: [] } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue([]);
  vi.mocked(prisma.refundFact.findFirst).mockResolvedValue({ id: 'unknown-shift' } as never);
  await expect(ShiftService.getReport('shift-1')).rejects.toMatchObject({ errorCode: 'UNATTRIBUTED_REFUND' });
  await expect(DailySettlementService.calculate('shift-1')).rejects.toMatchObject({ errorCode: 'UNATTRIBUTED_REFUND' });
  expect(prisma.refundFact.groupBy).not.toHaveBeenCalled();
});

it('both drawer readers return unknown when no reliable tender was recorded', async () => {
  const order = { status: 'completed', totalAmount: 60, paymentMethod: 'CASH', payments: [] };
  vi.mocked(prisma.shift.findFirst).mockResolvedValue({ id: 's', staff: { fullName: '' }, orders: [order] } as never);
  vi.mocked(prisma.order.findMany).mockResolvedValue([order] as never);
  await expect(DailySettlementService.calculate('s')).rejects.toMatchObject({ errorCode: 'UNRECONCILED_PAYMENT' });
  await expect(ShiftService.getReport('s')).rejects.toMatchObject({ errorCode: 'UNRECONCILED_PAYMENT' });
});

it('legacy create contract accepts signed amounts for every tender but not a negative count', async () => {
  const { createDailySettlementSchema: { body } } = await import('../modules/daily-settlements/daily-settlements.schema');
  const signed = { shiftId: 's', date: '2026-01-31T00:00:00.000Z', totalSales: -80, totalOrders: 0,
    cashAmount: -20, cardAmount: -20, linePayAmount: -20, otherAmount: -20 };
  expect(body.parse(signed)).toEqual(signed);
  expect(body.safeParse({ ...signed, totalOrders: -1 }).success).toBe(false);
});
