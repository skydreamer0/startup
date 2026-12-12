import { describe, expect, it, vi } from 'vitest';
import { claimAndPost } from '../../../platform/commands/result-repository';
import { Prisma } from '@prisma/client';
import { confirmPostedSale, verifyStoredSale } from '../stored-sale';

const at = '2026-12-12T07:00:00.000Z';
const link = { tenantId: 'tenant', orderId: 'order', payloadHash: 'a'.repeat(64) };
const item = { id: 'i', orderId: 'order', productId: 'p', unitPrice: '0.1000', quantity: 3, finalUnitPrice: '0.1000', discountRate: 0 };
const payment = { id: 'cash', tenantId: 'tenant', orderId: 'order', method: 'CASH', amount: '0.1' };
const legacy = { id: 'order', tenantId: 'tenant', customerId: 'customer', status: 'completed', paymentStatus: 'paid',
  totalAmount: '0.3000', shippingAddress: null, orderNumber: 'POS-20261212-00001', orderType: 'WALK_IN',
  paymentMethod: 'CASH', shiftId: 'shift', discountAmount: '0', discountNote: null, salesStaffId: 'staff',
  createdAt: at, updatedAt: at, items: [item],
  payments: [payment, { ...payment, method: 'CARD', id: 'card', amount: '0.2000' }] };
const identity = { tenantId: 'tenant', kind: 'POS_CHECKOUT', commandId: 'command', payloadHash: link.payloadHash };

describe('historical checkout result proof', () => {
  it('does not rewrite old row order, split payments, decimal strings or missing business dates', () => {
    for (const row of [legacy, { ...legacy, businessDate: null }, { ...legacy, businessDate: at }]) {
      const before = JSON.stringify(row);
      verifyStoredSale(row, link);
      expect(JSON.stringify(row)).toBe(before);
    }
    const dto = { commandId: 'command', shiftId: 'shift', cartItems: [{ productId: 'p', quantity: 3, discountRate: 0 }],
      paymentMethod: 'CASH' as const, orderDiscountAmount: 0,
      payments: [{ method: 'CASH' as const, amount: 0.1 }, { method: 'CARD' as const, amount: 0.2 }] };
    verifyStoredSale(legacy, link, dto);
    expect(() => verifyStoredSale(legacy, link, { ...dto, payments: undefined })).toThrow();
    expect(() => verifyStoredSale(legacy, link, { ...dto, payments: [dto.payments[0], dto.payments[0]] })).toThrow();
    expect(() => verifyStoredSale(legacy, link, { ...dto, orderDiscountAmount: 1 })).toThrow();
    expect(() => verifyStoredSale(legacy, link, { ...dto, orderDiscountNote: 'changed' })).toThrow();
    expect(() => verifyStoredSale(legacy, link, {
      ...dto, cartItems: [{ ...dto.cartItems[0], discountRate: 5 }],
    })).toThrow();
    for (const patch of [{ paymentMethod: 'CARD' as const }, { shiftId: 'other' }, { customerId: 'other' },
      { salesStaffId: 'other' }, { cartItems: [{ ...dto.cartItems[0], quantity: 2 }] }]) {
      expect(() => verifyStoredSale(legacy, link, { ...dto, ...patch })).toThrow();
    }
    expect(() => verifyStoredSale(legacy, { ...link, orderId: null })).toThrow();
    expect(() => verifyStoredSale(legacy, { ...link, payloadHash: link.payloadHash + '\n' })).toThrow();
  });

  it('does not report malformed receipt data as a confirmed success or as a missing command', () => {
    for (const patch of [
      { id: 'other' }, { tenantId: 'other' }, { status: 'refunded' }, { paymentStatus: 'unpaid' },
      { totalAmount: null }, { totalAmount: '1e3' }, { totalAmount: '100000000' }, { totalAmount: '0.00001' },
      { businessDate: '2025-02-29T00:00:00Z' }, { schemaVersion: 2 }, { reservation: {} },
      { adminPin: 'SYNTHETIC' }, { customer: {} }, { payments: [] }, { items: [] },
      { items: [item, item] }, { payments: [payment, payment] }, { shippingAddress: 'SYNTHETIC' },
      { items: [{ ...item, orderId: 'other' }] }, { items: [{ ...item, quantity: 0 }] },
      { items: [{ ...item, costPrice: '1' }] }, { payments: [{ ...payment, tenantId: 'other' }] },
      { payments: [{ ...payment, orderId: 'other' }] }, { payments: [{ ...payment, amount: -1 }] },
    ]) {
      expect(() => verifyStoredSale({ ...legacy, ...patch }, link)).toThrow(expect.objectContaining({
        statusCode: 503, errorCode: 'COMMAND_UNKNOWN',
      }));
    }
  });

  it.each([1, 2])('uses the original store, actor and request version during v%i replay', async version => {
    const data = version === 1 ? identity : { ...identity, actorId: 'user', storeId: 'tenant',
      expectedRevision: 0, payloadVersion: 2, resultVersion: 1 };
    const checkoutCommand = {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findFirst: vi.fn().mockResolvedValue({ ...link, status: 'SUCCEEDED', resultVersion: version === 1 ? null : 1, result: legacy }),
      updateMany: vi.fn(),
    };
    const post = vi.fn();
    const verify = (raw: unknown, orderId: string | null) => verifyStoredSale(raw, { ...link, orderId });
    await expect(claimAndPost({ checkoutCommand }, data, post, undefined, verify)).resolves.toEqual(legacy);
    expect(checkoutCommand.findFirst).toHaveBeenCalledWith({ where: {
      tenantId: 'tenant', storeId: 'tenant', actorId: version === 1 ? null : 'user', kind: 'POS_CHECKOUT',
      commandId: 'command', payloadVersion: version === 1 ? null : 2, expectedRevision: version === 1 ? null : 0,
    } });
    checkoutCommand.findFirst.mockResolvedValueOnce({ ...link, orderId: 'other', result: legacy,
      status: 'SUCCEEDED', resultVersion: version === 1 ? null : 1 });
    await expect(claimAndPost({ checkoutCommand }, data, post, undefined, verify)).rejects.toMatchObject({ errorCode: 'COMMAND_UNKNOWN' });
    expect(post).not.toHaveBeenCalled();
    expect(checkoutCommand.updateMany).not.toHaveBeenCalled();
  });

  it('does not mark a corrupt fresh result complete', async () => {
    const checkoutCommand = { createMany: vi.fn().mockResolvedValue({ count: 1 }), findFirst: vi.fn(), updateMany: vi.fn() };
    await expect(claimAndPost({ checkoutCommand }, identity, async () => ({ result: legacy, orderId: 'other' }),
      undefined, (raw, orderId) => verifyStoredSale(raw, { ...link, orderId })))
      .rejects.toMatchObject({ errorCode: 'COMMAND_UNKNOWN' });
    expect(checkoutCommand.updateMany).not.toHaveBeenCalled();
  });
});

const scoped = { ...link, storeId: 'store' };
function original() {
  const D = Prisma.Decimal;
  return {
    ...legacy, storeId: 'store', status: 'refunded', paymentStatus: 'refunded', discountNote: '[退款]',
    createdAt: new Date(at), updatedAt: new Date('2026-12-15T00:00:00Z'), businessDate: null as Date | null,
    financePolicyVersion: null as string | null,
    totalAmount: new D('0.30'), discountAmount: new D(0),
    items: [{ ...item, tenantId: 'tenant', storeId: 'store', unitPrice: new D('0.10'), finalUnitPrice: new D('0.1'),
      netAmount: new D('0.300'), discountRateExact: new D('0'),
      packageRevisionId: null, packageCount: null, unitsPerPackage: null, stockUnitAtSale: null }],
    payments: legacy.payments.map(row => ({ ...row, storeId: 'store', amount: new D(row.amount) })).reverse(),
  };
}

describe('check sale facts before returning a saved success', () => {
  const unknown = { errorCode: 'COMMAND_UNKNOWN', statusCode: 503 };
  it('uses the original tender and line records even after refund and payment reordering', async () => {
    const row = original();
    const tx = { order: { findFirst: vi.fn().mockResolvedValue(row) } };
    const read = () => confirmPostedSale(tx as unknown as Parameters<typeof confirmPostedSale>[0], legacy, scoped);
    await read();
    expect(tx.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'order', tenantId: 'tenant', storeId: 'store' },
    }));
    expect(JSON.stringify(tx.order.findFirst.mock.calls)).not.toMatch(/costPrice|retailPrice|discountNote|paymentStatus|shippingAddress/);
    row.financePolicyVersion = 'TEST';
    await read();
    row.items[0].discountRateExact = new Prisma.Decimal('99');
    await expect(read()).rejects.toMatchObject(unknown);
    row.items[0].discountRateExact = new Prisma.Decimal('0');
    row.items[0].netAmount = new Prisma.Decimal('0.2999');
    await expect(read()).rejects.toMatchObject(unknown);
  });
  it('compares a legacy split as posted and enforces equal tenders only on exact orders', async () => {
    const row = original();
    row.payments[0].amount = new Prisma.Decimal('0.1999');
    const receipt = { ...legacy, payments: [payment, { ...legacy.payments[1], amount: '0.1999' }] };
    const tx = { order: { findFirst: vi.fn().mockResolvedValue(row) } };
    const read = () => confirmPostedSale(tx as unknown as Parameters<typeof confirmPostedSale>[0], receipt, scoped);
    await read();
    row.financePolicyVersion = 'TEST';
    await expect(read()).rejects.toMatchObject(unknown);
  });
  const gaps: Record<string, (order: ReturnType<typeof original>) => void> = {
    'missing tender': row => { row.payments.pop(); },
    'wrong tender ID': row => { row.payments[0].id = 'other'; },
    'crossed tender IDs': row => { [row.payments[0].id, row.payments[1].id] = [row.payments[1].id, row.payments[0].id]; },
    'wrong tender amount': row => { row.payments[0].amount = new Prisma.Decimal('1'); },
    'wrong tender method': row => { row.payments[0].method = 'OTHER'; },
    'wrong tender store': row => { row.payments[0].storeId = 'cross'; },
    'wrong line tenant': row => { row.items[0].tenantId = 'cross'; },
    'wrong line price': row => { row.items[0].finalUnitPrice = new Prisma.Decimal('0.2'); },
    'wrong line ID': row => { row.items[0].id = 'other'; },
    'different original total': row => { row.totalAmount = new Prisma.Decimal('0.4'); },
    'wrong shift': row => { row.shiftId = 'other'; },
    'different business date': row => { row.businessDate = new Date(at); },
  };
  it.each(Object.keys(gaps))('requires a consistent restore (%s)', async label => {
    const order = original();
    gaps[label](order);
    const tx = { order: { findFirst: vi.fn().mockResolvedValue(order) } };
    await expect(confirmPostedSale(tx as unknown as Parameters<typeof confirmPostedSale>[0], legacy, scoped))
      .rejects.toMatchObject(unknown);
  });
  it('awaits asynchronous evidence before completing a new command or replaying a prior one', async () => {
    for (const count of [0, 1]) {
      const checkoutCommand = {
        createMany: vi.fn().mockResolvedValue({ count }),
        findFirst: vi.fn().mockResolvedValue({ ...link, status: 'SUCCEEDED', resultVersion: null, result: legacy }),
        updateMany: vi.fn(),
      };
      const proof = async () => { await Promise.resolve(); throw new Error('incomplete'); };
      await expect(claimAndPost({ checkoutCommand }, identity, async () => ({ result: legacy, orderId: legacy.id }),
        undefined, proof)).rejects.toThrow('incomplete');
      expect(checkoutCommand.updateMany).not.toHaveBeenCalled();
    }
  });
});
