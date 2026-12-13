import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createOrderBody, orderDetailResponse, orderFilter, posOrderResponse, readSameOrder,
  readOrderList, verifyOrderJoins, verifyPendingOrder, orderCreatedResponse,
  readTodayOrders, todayOrdersQuery, updateOrderBody,
} from '../modules/orders/order-contract.generated';
import { overviewQuery, readInventoryOverview } from '../modules/inventory/inventory-overview.generated';
import { readStockLedgerReplay } from '../modules/inventory/stock-ledger-replay.generated';
import { claimAndPost } from '../platform/commands/result-repository';
import { AppError } from '../lib/errors';

const id = randomUUID(), productId = randomUUID(), itemId = randomUUID(), batchId = randomUUID();
const instant = '2026-12-13T00:00:00.000Z';
const secret = 'PRIVATE_FIXTURE';
const internal = { costEvidence: secret, unitCost: secret, costPrice: secret, patient: secret, pin: secret,
  passwordHash: secret, accessToken: secret, refreshToken: secret, original: secret };
const allocation = {
  id: randomUUID(), orderId: id, orderItemId: itemId, productId, batchId, movementId: randomUUID(),
  quantity: 1, expiryDateAtSale: instant, createdAt: instant,
  batch: { id: batchId, batchNumber: 'AA', expiryDate: instant, ...internal }, ...internal,
};
const item = {
  id: itemId, orderId: id, productId, quantity: 1, unitPrice: '7.0012', finalUnitPrice: null,
  product: { id: productId, sku: '00002', name: '合成商品', ...internal }, batchAllocations: [allocation], ...internal,
};
const order = {
  id, createdAt: instant, totalAmount: '7.0012', orderNumber: null, status: 'pending', paymentStatus: 'unpaid',
  customerId: 'customer', customer: { name: null, phone: null, lineUid: secret, ...internal }, ...internal,
  shiftId: 's1', paymentMethod: 'CASH', discountAmount: '0', shippingAddress: 'delivery', items: [item],
};
const success = (data: unknown) => ({ success: true, data });

describe('v1 order readers at the wire boundary', () => {
  it('keeps nullable legacy fields, exact decimals and leading zeros while projecting nested fields', () => {
    const pos = readSameOrder(posOrderResponse.parse(success(order)), id);
    const admin = orderDetailResponse.parse(success(order));
    expect(pos.data.items[0].product.sku).toBe('00002');
    expect(admin.data).toMatchObject({ totalAmount: '7.0012', orderNumber: null, customer: { name: null, phone: null } });
    expect(admin.data.items[0].batchAllocations?.[0].batch.id).toBe(batchId);
    expect(pos.data).not.toHaveProperty('customer');
    expect(pos.data).not.toHaveProperty('shippingAddress');
    expect(JSON.stringify([admin, pos, readTodayOrders(success([order]), 's1')])).not.toContain(secret);
    expect(() => readSameOrder(pos, 'other')).toThrow();
    expect(() => readTodayOrders(success([order]), 's2')).toThrow();
    expect(() => readTodayOrders(success([order, order]), 's1')).toThrow();
  });
  it('applies the CRM read ceiling before the response can enter an order cache', () => {
    const header = { ...order, _count: { items: 1 }, customer: { id: order.customerId, name: secret, phone: secret } };
    const minimum = readOrderList(success([header]), { status: 'pending' }, ['read:orders']).data;
    expect(minimum[0]).toMatchObject({ customer: { name: null, phone: null }, shippingAddress: null });
    expect(JSON.stringify(minimum)).not.toContain(secret);
    const crm = readOrderList(success([header]), { customerId: order.customerId }, ['read:orders', 'read:crm']).data;
    expect(crm[0].customer).toEqual({ name: secret, phone: secret });
    expect(crm[0].shippingAddress).toBe('delivery');
    expect(() => readOrderList(success([header]), { customerId: 'other' }, ['read:crm'])).toThrow();
    expect(() => readOrderList(success([header]), { status: 'cancelled' })).toThrow();
    expect(() => readOrderList(success([{ ...header, customer: { ...header.customer, id: 'other' } }]), {})).toThrow();
    expect(() => verifyOrderJoins({ ...order, items: [{ ...item, batchAllocations: [{
      ...allocation, batch: { ...allocation.batch, productId: 'other' },
    }] }] })).toThrow();
  });

  it('verifies the pending order identity, exact sum and all occurrences independently of database order', () => {
    const first = { ...item, quantity: 1, unitPrice: '0.1000' };
    const second = { ...item, id: randomUUID(), quantity: 2, unitPrice: '0.1' };
    const invoice = { ...order, shiftId: null, totalAmount: '0.3', items: [second, first] };
    const request = { customerId: order.customerId, shippingAddress: 'delivery',
      items: [{ productId, quantity: 1 }, { productId, quantity: 2 }] };
    const read = (row: unknown) => verifyPendingOrder(orderCreatedResponse.parse(success(row)).data, request);
    expect(read(invoice).totalAmount).toBe('0.3');
    expect(read({ ...invoice, shippingAddress: null }).shippingAddress).toBeNull();
    for (const patch of [
      { items: [first, first] }, { items: [{ ...first, id: randomUUID() }, first] },
      { items: [{ ...second, orderId: 'elsewhere' }, first] }, { items: [{ ...second, quantity: 1 }, first] },
      { status: 'unknown' }, { paymentStatus: 'paid' }, { customerId: 'other' }, { shippingAddress: 'other' },
      { shiftId: 's1' }, { orderNumber: 'POS' }, { discountAmount: '0.01' },
      { totalAmount: '0.3001' }, { totalAmount: '0.30001' }, { totalAmount: '100000000' },
    ]) expect(() => read({ ...invoice, ...patch })).toThrow();
    expect(orderFilter.safeParse({ status: 'unsupported' }).success).toBe(false);
    expect(() => readTodayOrders(success([{ ...order, shiftId: undefined }]), 's1')).toThrow();
  });

  it('does not accept inconsistent order, item, allocation, product or lot identities', () => {
    for (const invalid of [
      { ...item, orderId: 'other' }, { ...item, productId: 'other' },
      { ...item, batchAllocations: [{ ...allocation, orderItemId: 'other' }] },
      { ...item, batchAllocations: [{ ...allocation, batchId: 'other' }] },
      { ...item, batchAllocations: [allocation, allocation] },
    ]) {
      expect(posOrderResponse.safeParse(success({ ...order, items: [invalid] })).success).toBe(false);
    }
  });
  it('rejects duplicated selectors, invalid quantities and attempts to use generic status changes as refunds', () => {
    expect(orderFilter.safeParse({ status: ['pending','paid'] }).success).toBe(false);
    expect(todayOrdersQuery.safeParse({ shiftId: ['a', 'b'] }).success).toBe(false);
    expect(todayOrdersQuery.safeParse({ storeId: 's' }).success).toBe(false);
    expect(updateOrderBody.safeParse({ status: 'refunded' }).success).toBe(false);
    expect(updateOrderBody.safeParse({ status: 'completed', paymentStatus: 'paid' }).success).toBe(false);
    const valid = { customerId: 'c', items: [{ productId, quantity: 1 }] };
    expect(createOrderBody.parse(valid)).toEqual(valid);
    for (const quantity of [0, -1, 1.5, 2147483648, '1', null]) {
      expect(createOrderBody.safeParse({ ...valid, items: [{ productId, quantity }] }).success).toBe(false);
    }
    for (const patch of [{ items: [] }, { actorId: 'other' }, { payloadVersion: 3 }, { storeId: 'other' }]) {
      expect(createOrderBody.safeParse({ ...valid, ...patch }).success).toBe(false);
    }
  });
});

describe('shared stock reads', () => {
  it('bounds singleton filters and fails closed on contradictory pages and stock', () => {
    expect(overviewQuery.parse({})).toEqual({ page: 1, limit: 25, risk: 'all' });
    expect(overviewQuery.parse({ page: '1000000', limit: '100' })).toMatchObject({ page: 1000000, limit: 100 });
    for (const bad of [{ page: '1000001' }, { limit: '101' }, { limit: '1\n' }, { q: ['a','b'] }, { tenantId: 't' }, { risk: 'future' }]) {
      expect(overviewQuery.safeParse(bad).success).toBe(false);
    }
    const row = {
      id, sku: '0', name: '合成', categoryId: null, categoryName: null, strength: null, stockUnitLabel: null,
      bookQuantity: 3, sellableQuantity: null, reservedQuantity: 2, blockedQuantity: null, quarantineQuantity: 0,
      nearExpiryQuantity: null, expiredQuantity: null, safetyStock: null, nextExpiryDate: null,
      bookStockoutState: 'nonzero', sellableStockoutState: 'unknown', dataQuality: 'incomplete',
      reasonCodes: ['LOCATION_UNKNOWN'], locations: [], locationCount: 0, ...internal,
    };
    const page = { page: 1, limit: 25, storeId: 's' };
    const data = { ...page, total: 1, observedAt: instant, items: [row], categories: [],
      summary: { matchedProducts: 1, reorder: null, sellableZero: 0, bookZero: 0, nearExpiry: 0, expired: 0, restricted: 0, review: 1 },
    };
    const value = readInventoryOverview(success(data), page);
    expect(value.items[0].sellableQuantity).toBeNull();
    expect(JSON.stringify(value)).not.toContain(secret);
    for (const patch of [{ schemaVersion: 3 }, { storeId: 'other' }, { page: 2 }, { items: [{ ...row, sellableQuantity: 0 }] },
      { items: [{ ...row, sellableStockoutState: 'zero' }] }, { items: [{ ...row, nextExpiryDate: '2025-02-29' }] }]) {
      expect(() => readInventoryOverview(success({ ...data, ...patch }), page)).toThrow();
    }
  });
  it('retains signed legacy differences beyond safe integer and never accepts a false match', () => {
    const row = { stockLocationId: null, batchId: null, disposition: 'QUARANTINE',
      stored: '9007199254740993', rebuilt: '9007199254740994', difference: '-1', ...internal };
    const data = { productId, matches: false, rows: [row] };
    const value = readStockLedgerReplay(success(data), productId);
    expect(value.rows[0].difference).toEqual('-1');
    expect(JSON.stringify(value)).not.toContain(secret);
    for (const bad of [{ matches: true }, { schemaVersion: 4 }, { rows: [row, row] }, { rows: [{ ...row, difference: '-1\n' }] }]) {
      expect(() => readStockLedgerReplay(success({ ...data, ...bad }), productId)).toThrow();
    }
  });
});
describe('command authority after a pending claim wait', () => {
  it.each([0, 1])('checks domain authority before returning or posting when claim.count is %i', async count => {
    const steps: string[] = [];
    const checkoutCommand = {
      createMany: vi.fn(async () => { steps.push('claim'); return { count }; }),
      findFirst: vi.fn(), updateMany: vi.fn(),
    };
    const identity = { tenantId: 't', actorId: 'u', storeId: 's', commandId: id, kind: 'RETURN_DISPOSITION', payloadHash: 'a'.repeat(64) };
    const post = vi.fn();
    const check = async () => { steps.push('current-office'); throw new AppError(403, 'denied'); };
    await expect(claimAndPost({ checkoutCommand }, identity, post, check)).rejects.toMatchObject({ statusCode: 403 });
    expect(steps).toEqual(['claim', 'current-office']);
    expect(post).not.toHaveBeenCalled();
    expect(checkoutCommand.findFirst).not.toHaveBeenCalled();
    expect(checkoutCommand.updateMany).not.toHaveBeenCalled();
  });
});
