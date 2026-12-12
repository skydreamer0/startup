import { describe, expect, it, vi } from 'vitest';
import { claimAndPost } from '../../../platform/commands/result-repository';
import { verifyStoredSale } from '../stored-sale';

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
      paymentMethod: 'CASH' as const, orderDiscountAmount: 0 };
    verifyStoredSale(legacy, link, dto);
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
