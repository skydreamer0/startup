import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { CheckoutPayload } from '../api/pos';

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();

vi.mock('../api/client', () => ({
  default: { get, post, patch },
}));

describe('posApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps verified durable checkout metadata, rejects partial or unknown protocols', async () => {
    const { posApi } = await import('../api/pos');
    const identity = { tenantId: 'tenant-A', userId: 'user-A' };
    const protocol = { checkoutRecoveryVersion: 2, checkoutDraftWatermark: 'snapshot', canReconcileCheckout: false };
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: { ...identity, ...protocol, ignored: 'not-public' } } });
    expect((await posApi.getCheckoutContext()).data.data).toEqual({ ...identity, ...protocol });
    for (const invalid of [{ ...protocol, checkoutRecoveryVersion: 3 }, { checkoutRecoveryVersion: 2 },
      { ...protocol, checkoutDraftWatermark: '' }, { ...protocol, canReconcileCheckout: 'true' }]) {
      get.mockResolvedValueOnce({ status: 200, data: { success: true, data: { ...identity, ...invalid } } });
      await expect(posApi.getCheckoutContext()).rejects.toThrow();
    }
  });

  it('reads the package journal as v2 but refuses v3 delivery in the cart journal', async () => {
    const { checkoutIntents } = await import('../api/checkoutIntents');
    const intent = { commandId: 'cmd', shiftId: 'shift', status: 'PREPARED', payloadHash: 'b'.repeat(64), payloadVersion: 2 };
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: intent } });
    expect(await checkoutIntents.get('cmd')).toEqual(intent);
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: { ...intent, payloadVersion: 3 } } });
    await expect(checkoutIntents.get('cmd')).rejects.toThrow();
  });

  it('binds the generated cashier acknowledgement to the original command, not a different successful receipt', async () => {
    const { checkoutIntents } = await import('../api/checkoutIntents');
    const key = { commandId: 'cmd', shiftId: 'shift', payloadHash: 'a'.repeat(64), payloadVersion: 1 };
    const ack = { commandId: key.commandId, checkoutDraftWatermark: 'after-sale' };
    post.mockResolvedValueOnce({ data: { success: true, data: ack } });
    expect((await checkoutIntents.ack(key)).data.data).toEqual(ack);
    expect(post).toHaveBeenCalledWith('/pos/checkout-intents/cmd/ack', { payloadHash: key.payloadHash });
    post.mockResolvedValueOnce({ data: { success: true, data: { ...ack, commandId: 'other-command' } } });
    await expect(checkoutIntents.ack(key)).rejects.toThrow('原交易簽收回覆不符');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('requests products with query, category, and in-stock params', async () => {
    const { posApi } = await import('../api/pos');

    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
    await posApi.getProducts('pan', '11111111-1111-4111-8111-111111111112');

    expect(get).toHaveBeenCalledWith('/pos/products', {
      params: { q: 'pan', categoryId: '11111111-1111-4111-8111-111111111112', inStockOnly: 'true' },
    });
  });

  it('can request products without the in-stock-only filter', async () => {
    const { posApi } = await import('../api/pos');

    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
    await posApi.getProducts(undefined, undefined, false);

    expect(get).toHaveBeenCalledWith('/pos/products', {
      params: { q: undefined, categoryId: undefined, inStockOnly: 'false' },
    });
  });

  it('posts checkout payloads to the checkout endpoint', async () => {
    const { posApi } = await import('../api/pos');
    const payload: CheckoutPayload = {
      commandId: '11111111-1111-4111-8111-111111111111',
        cartItems: [{ productId: 'p1', quantity: 2, discountRate: 0 }],
      paymentMethod: 'CASH',
      orderDiscountAmount: 0,
      shiftId: 'shift-1',
      salesStaffId: 'staff-1',
    };

    const receipt = {
      id: 'sale-1', orderNumber: 'POS-20280229-00001', paymentMethod: 'CASH', totalAmount: '20.0002',
      items: [{ productId: 'p1', quantity: 2, unitPrice: '10.0001', finalUnitPrice: '10.0001' }],
    };
    post.mockResolvedValueOnce({ status: 201, data: { success: true, data: receipt } });
    const result = await posApi.checkout(payload);
    expect(result.data.data).toEqual(receipt);
    expect(post).toHaveBeenCalledWith('/pos/checkout', payload);
    expect(post.mock.calls[0][1]).toBe(payload);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('requests customer lookup by phone or member code', async () => {
    const { posApi } = await import('../api/pos');

    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: null } });
    await posApi.lookupCustomer('0912345678');

    expect(get).toHaveBeenCalledWith('/pos/customer-lookup', {
      params: { q: '0912345678' },
    });
  });

  it('binds customer data to the exact customer ID or the literal phone fragment', async () => {
    const { posApi } = await import('../api/pos');
    const customer = {
      id: 'customer-1', phone: '0900000123', name: '合成顧客', rfmSegment: 'new',
      totalSpent: 0, purchaseCount: 0, lastPurchaseDate: null, daysSinceLastPurchase: null,
      recentPurchases: [], supplementDueItems: [],
    };
    for (const q of ['customer-1', '000123', '000', ' 09000 ']) {
      get.mockResolvedValueOnce({ status: 200, data: { success: true, data: customer } });
      expect((await posApi.lookupCustomer(q)).data.data).toEqual(customer);
    }
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: customer } });
    await expect(posApi.lookupCustomer('customer-2')).rejects.toThrow(/會員/);
  });

  it('requests customer recommendations', async () => {
    const { posApi } = await import('../api/pos');

    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
    await posApi.getRecommendations('11111111-1111-4111-8111-111111111112');

    expect(get).toHaveBeenCalledWith('/pos/recommendations/11111111-1111-4111-8111-111111111112');
  });

  it('requires a confirmed shift lookup and never treats an incompatible reply as closed', async () => {
    const { posApi } = await import('../api/pos');
    for (const [status, data] of [
      [200, { success: true, data: null, version: 2 }],
      [202, { success: true, data: null }],
      [200, { success: true, data: { id: 's', status: 'CLOSED' } }],
    ]) {
      get.mockResolvedValueOnce({ status, data });
      await expect(posApi.getActiveShift()).rejects.toThrow();
    }
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: null } });
    expect((await posApi.getActiveShift()).data.data).toBeNull();
    expect(get).toHaveBeenCalledWith('/pos/shift/active', { timeout: 15000, headers: { 'Cache-Control': 'no-store' } });
  });

  it('projects older staff and product rows before returning them to the page', async () => {
    const { posApi } = await import('../api/pos');
    const old = { id: 'a', fullName: '員甲', email: 'staff@example.invalid', employeeCode: 'synthetic' };
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [old] } });
    expect((await posApi.getStaff()).data.data).toEqual([{ id: 'a', fullName: '員甲', email: '' }]);
    const product = { id: 'p', sku: '0003', name: '本地測試', retailPrice: '12.5000', stockQuantity: 2 };
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [{ ...product, costPrice: '7' }] } });
    expect((await posApi.getProducts()).data.data).toEqual([product]);
    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [{
      ...product, category: { id: 'c', name: 'test', schemaVersion: 99 },
    }] } });
    await expect(posApi.getProducts()).rejects.toThrow();
  });

  it('requests hot recommendations without a customer', async () => {
    const { posApi } = await import('../api/pos');

    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
    await posApi.getHotRecommendations();

    expect(get).toHaveBeenCalledWith('/pos/recommendations');
  });

  it('requests reorder forecast with a bounded limit', async () => {
    const { posApi } = await import('../api/pos');

    get.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
    await posApi.getReorderForecast(5);

    expect(get).toHaveBeenCalledWith('/pos/reorder-forecast', {
      params: { limit: 5 },
    });
  });

  it('opens and closes shifts through the shifts endpoints', async () => {
    const { posApi } = await import('../api/pos');

    const staffId = '11111111-1111-4111-8111-111111111111';
    const open = {
      id: 'shift-1', staffId, status: 'OPEN', openingCash: '1000', closingCash: null, notes: null,
      openedAt: '2026-02-01T08:00:00Z', closedAt: null,
      staff: { id: staffId, fullName: 'Synthetic', email: 'hidden' },
    };
    const closed = { ...open, status: 'CLOSED', closingCash: '2500', closedAt: '2026-02-01T15:30:00Z' };
    post.mockResolvedValueOnce({ status: 201, data: { success: true, data: open } });
    patch.mockResolvedValueOnce({ status: 200, data: { success: true, data: closed } });
    expect((await posApi.openShift(staffId, 1000)).data.data.staff).toEqual({ id: staffId, fullName: 'Synthetic' });
    expect((await posApi.closeShift('shift-1', 2500)).data.data.status).toBe('CLOSED');
    expect(post).toHaveBeenCalledWith('/shifts', { staffId, openingCash: 1000 }, { timeout: 15000 });
    expect(patch).toHaveBeenCalledWith('/shifts/shift-1/close', { closingCash: 2500 }, { timeout: 15000 });

    for (const other of [{ ...open, staffId: 'another' }, { ...open, version: 2 }, { ...open, openingCash: '1000.0001' }]) {
      post.mockResolvedValueOnce({ status: 201, data: { success: true, data: other } });
      await expect(posApi.openShift(staffId, 1000)).rejects.toThrow();
    }
    for (const other of [open, { ...closed, id: 'wrong' }, { ...closed, closingCash: '2500.0001' }]) {
      patch.mockResolvedValueOnce({ status: 200, data: { success: true, data: other } });
      await expect(posApi.closeShift('shift-1', 2500)).rejects.toThrow();
    }
    await expect(posApi.closeShift('shift-1', 1.00001)).rejects.toThrow();
    expect(patch).toHaveBeenCalledTimes(4);
  });

  it('checks the report belongs to the requested drawer and keeps signed amounts', async () => {
    const { posApi } = await import('../api/pos');
    const report = {
      shiftId: 's', staffName: 'Synthetic', openedAt: '2026-02-01T00:00:00Z', closedAt: null,
      openingCash: 50, closingCash: null, orderCount: 0, refundCount: 1,
      grossSales: 0, discountTotal: 0, refundTotal: 0.0001, netTotal: -0.0001,
      paymentBreakdown: { CASH: -0.0001 }, cashBalance: 49.9999, secret: 'private',
    };
    const response = { status: 200, data: { success: true, data: report } };
    get.mockResolvedValueOnce(response).mockResolvedValueOnce(response);
    const row = (await posApi.getShiftReport('s')).data.data;
    expect(row.paymentBreakdown.CASH).toBe(-0.0001);
    expect(row).not.toHaveProperty('secret');
    await expect(posApi.getShiftReport('other')).rejects.toThrow();
  });
});
