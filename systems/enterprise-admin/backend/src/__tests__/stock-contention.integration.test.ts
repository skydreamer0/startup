await vi.hoisted(async () => {
  const { ownPostingDatabase } = await import('./helpers/owned-posting-database');
  await ownPostingDatabase();
});
import { seedOpeningBalances } from './helpers/stock-opening';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';

// Synchronize actual PostgreSQL reads so both callers observe the last unit
// before either can debit it. No query results or writes are mocked.
const race = vi.hoisted(() => ({
  productId: '',
  arrivals: 0,
  release: () => {},
  gate: Promise.resolve(),
  batchProductId: '',
  beforeBatchDebit: () => Promise.resolve(),
  failAllocationAfter: -1,
  allocationWrites: 0,
  afterAllocation: (): void => {},
  refundOrderId: '',
}));

vi.mock('../lib/prisma', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/prisma')>();
  async function rendezvous(productId: string | undefined) {
    if (productId !== race.productId) return;
    if (++race.arrivals === 2) race.release();
    await race.gate;
  }
  return {
    ...actual,
    prisma: actual.prisma.$extends({
      query: {
        product: {
          async findFirst({ args, query }) {
            const result = await query(args);
            await rendezvous(result?.id);
            return result;
          },
          async findUnique({ args, query }) {
            const result = await query(args);
            await rendezvous(result?.id);
            return result;
          },
        },
        productBatch: {
          async findMany({ args, query }) {
            const result = await query(args);
            if (result.some((batch) => batch.productId === race.batchProductId)) await race.beforeBatchDebit();
            return result;
          },
        },
        saleBatchAllocation: {
          async createMany({ args, query }) {
            if (race.failAllocationAfter === race.allocationWrites++) throw new Error('Injected allocation persistence failure');
            const saved = await query(args);
            race.afterAllocation();
            return saved;
          },
        },
        order: {
          async findFirst({ args, query }) {
            const result = await query(args);
            if (result?.id === race.refundOrderId && result.status === 'completed') {
              if (++race.arrivals === 2) race.release();
              await race.gate;
            }
            return result;
          },
        },
      },
    }),
  };
});

import { basePrisma } from '../lib/prisma';
import { tenantContext } from '../lib/tenant.context';
import { CheckoutService } from '../modules/pos/checkout.service';
import { OrderService } from '../modules/orders/order.service';
import { postGeneralOrder, readGeneralOrder } from '../modules/orders/general-order.service';
import { ProductBatchService } from '../modules/product-batches/product-batches.service';
import { saleExpiryCutoff } from '../lib/batch-expiry';
import { createProductBatchSchema } from '../modules/product-batches/product-batches.schema';


async function fixture(quantity: number) {
  const tenantId = randomUUID();
  await basePrisma.tenant.create({ data: { id: tenantId, name: 'Stock regression', slug: tenantId } });
  const staff = await basePrisma.user.create({ data: {
    tenantId, email: `${tenantId}@stock.test`, fullName: 'Test cashier', passwordHash: 'not-a-login-hash',
  } });
  const customer = await basePrisma.customer.create({ data: { tenantId, phone: 'WALK_IN' } });
  const shift = await basePrisma.shift.create({ data: { tenantId, staffId: staff.id } });
  const product = await basePrisma.product.create({ data: {
    tenantId, sku: 'TEST', name: 'Test product', retailPrice: 100, costPrice: 40, stockQuantity: quantity,
  } });
  const batch = await basePrisma.productBatch.create({ data: {
    tenantId, productId: product.id, batchNumber: 'LOT-1', expiryDate: new Date('2099-01-01'),
    quantity, costPrice: 40,
    status: 'RELEASED',
  } });
  await seedOpeningBalances(basePrisma, tenantId, product.id);
  return { tenantId, customer, shift, product, batch };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function inTenant<T>(f: Fixture, callback: () => Promise<T>) {
  return tenantContext.run({ tenantId: f.tenantId, plan: 'pro' }, callback);
}

function checkout(f: Fixture, quantities = [1]) {
  return inTenant(f, () => CheckoutService.checkout({
    commandId: randomUUID(),
    shiftId: f.shift.id, paymentMethod: 'CASH', orderDiscountAmount: 0,
    cartItems: quantities.map((quantity) => ({ productId: f.product.id, quantity, discountRate: 0 })),
  }));
}

function order(f: Fixture, quantities = [1]) {
  return inTenant(f, () => OrderService.createOrder({
    customerId: f.customer.id,
    items: quantities.map((quantity) => ({ productId: f.product.id, quantity })),
  }));
}

async function saleState(f: Fixture) {
  const where = { tenantId: f.tenantId };
  return Promise.all([
    basePrisma.product.findMany({ where }), basePrisma.productBatch.findMany({ where }),
    basePrisma.stockBalance.findMany({ where }), basePrisma.stockEntry.findMany({ where }),
    basePrisma.inventoryTransaction.findMany({ where }), basePrisma.saleBatchAllocation.findMany({ where }),
    basePrisma.order.findMany({ where, include: { items: true } }), basePrisma.orderPayment.findMany({ where }),
    basePrisma.orderNumberCounter.findMany({ where }), basePrisma.checkoutCommand.findMany({ where }),
    basePrisma.customer.findMany({ where }), basePrisma.interaction.findMany({ where }),
  ]);
}

afterEach(async () => {
  race.release();
  race.productId = '';
  race.batchProductId = '';
  race.beforeBatchDebit = () => Promise.resolve();
  race.failAllocationAfter = -1;
  race.allocationWrites = 0;
  race.afterAllocation = () => {};
  race.refundOrderId = '';
  vi.useRealTimers();

});

describe('scoped general-order creation and recovery (real PostgreSQL)', () => {
  async function setup() {
    const { grantFixtureRole } = await import('./helpers/live-role-fixture');
    const f = await fixture(4);
    const scope = { tenantId: f.tenantId, storeId: f.tenantId, actorId: f.shift.staffId };
    const grants = ['create:orders', 'read:orders', 'update:orders', 'manage:pos'];
    await grantFixtureRole(basePrisma, scope.tenantId, scope.actorId, grants);
    const run = <T>(call: () => Promise<T>, requestPermissions = grants) =>
      tenantContext.run({ ...scope, plan: 'pro', requestPermissions }, call);
    const command = { scope, payloadVersion: 2 as const, expectedRevision: 0 as const, commandId: randomUUID(),
      payload: { customerId: f.customer.id, shippingAddress: 'PRIVATE-ADDRESS',
        items: [{ productId: f.product.id, quantity: 2, expectedUnitPrice: '100.0000' }] } };
    const query = () => readGeneralOrder({ commandId: command.commandId });
    const post = () => postGeneralOrder(command);
    return { f, scope, grants, run, command, query, post };
  }

  it('binds the immutable unpaid acknowledgement to one actor, order, price and movement across simultaneous submissions', async () => {
    const { f, scope, run, command, query, post } = await setup();
    expect((await run(query)).data.status).toBe('UNKNOWN');
    const [a, b] = await Promise.all([run(post), run(post)]);
    expect(b).toEqual(a);
    expect(a.data.result).toMatchObject({ status: 'pending', paymentStatus: 'unpaid', totalAmount: '200', lineCount: 1 });
    expect(JSON.stringify(a)).not.toMatch(/PRIVATE-ADDRESS|costPrice|customerId|password|phone/);
    expect(await run(query)).toEqual(a);
    const { id } = a.data.result;
    const where = { tenantId: f.tenantId };
    const original = await basePrisma.checkoutCommand.findFirstOrThrow({ where });
    expect(original).toMatchObject({ ...scope, kind: 'GENERAL_ORDER_CREATE', orderId: id,
      expectedRevision: 0, payloadVersion: 2, resultVersion: 2, result: a.data.result });
    expect(await basePrisma.order.count({ where })).toBe(1);
    expect(await basePrisma.orderPayment.count({ where })).toBe(0);
    const evidence = await basePrisma.auditLog.findMany({ where: {
      ...where, userId: scope.actorId, storeId: scope.storeId, resourceId: id, commandId: command.commandId,
      action: 'GENERAL_ORDER_CREATE', resourceType: 'Order',
    } });
    expect(evidence).toHaveLength(1);
    expect(JSON.parse(evidence[0].newValue!)).toEqual({ version: 3, lineDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(evidence)).not.toMatch(/PRIVATE-ADDRESS|customerId|unitPrice|retailPrice|costPrice/);
    expect(await basePrisma.saleBatchAllocation.count({ where: { ...where, orderId: id } })).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where: { ...where, commandId: command.commandId } })).toBe(1);
    expect(await basePrisma.customer.findFirst({ where })).toMatchObject({ purchaseCount: 1, totalSpent: 200 });
    expect(await basePrisma.product.findFirst({ where })).toMatchObject({ stockQuantity: 2 });
    const status = await run(() => OrderService.updateStatus(id, 'completed'));
    expect(status).toMatchObject({ status: 'completed', shippingAddress: null, customer: { name: null, phone: null } });
    await basePrisma.product.update({ where: { id: f.product.id }, data: { retailPrice: '125', costPrice: '95' } });
    const after = await saleState(f);
    expect(await run(post)).toEqual(a);
    expect(await run(query)).toEqual(a);
    await expect(run(() => postGeneralOrder({ ...command, payload: { ...command.payload, shippingAddress: 'changed' } })))
      .rejects.toMatchObject({ statusCode: 409, errorCode: 'COMMAND_PAYLOAD_CONFLICT' });
    await expect(run(() => CheckoutService.refundOrder(id))).rejects.toMatchObject({ statusCode: 409 });
    expect(await saleState(f)).toEqual(after);
  }, 15000);

  it('does not consume an order number, stock, a command key or CRM counters for a changed quote or actor', async () => {
    const { f, scope, run, command, post, query } = await setup();
    await basePrisma.product.update({ where: { id: f.product.id }, data: { retailPrice: '101.0000' } });
    const before = await saleState(f);
    await expect(run(post)).rejects.toMatchObject({ statusCode: 409, errorCode: 'ORDER_PRICE_CHANGED' });
    await expect(run(() => postGeneralOrder({ ...command, scope: { ...scope, storeId: randomUUID() } })))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(run(post, ['read:orders'])).rejects.toMatchObject({ statusCode: 403 });
    expect((await run(query)).data.status).toBe('UNKNOWN');
    expect(await saleState(f)).toEqual(before);
  });

  it('requires live roles after posting and will not disclose or replay an order across actors in the same store', async () => {
    const { grantFixtureRole } = await import('./helpers/live-role-fixture');
    const { f, scope, grants, run, post, query } = await setup();
    const actor = await basePrisma.user.create({ data: {
      tenantId: f.tenantId, email: randomUUID() + '@example.invalid', fullName: 'Synthetic', passwordHash: 'unused',
    } });
    await grantFixtureRole(basePrisma, f.tenantId, actor.id, grants);
    await run(post);
    const before = await saleState(f);
    const other = { ...scope, actorId: actor.id, plan: 'pro', requestPermissions: grants };
    expect((await tenantContext.run(other, query)).data.status).toBe('UNKNOWN');
    await expect(tenantContext.run(other, post)).rejects.toMatchObject({ statusCode: 403 });
    await basePrisma.userRole.deleteMany({ where: { tenantId: f.tenantId, userId: scope.actorId } });
    await expect(run(query)).rejects.toMatchObject({ statusCode: 403 });
    await expect(run(post)).rejects.toMatchObject({ statusCode: 403 });
    expect(await saleState(f)).toEqual(before);
  });
});

describe('FEFO and durable sale allocations (real PostgreSQL)', () => {
  it('rejects a batch already expired on the independent DB clock despite an earlier application date', async () => {
    const f = await fixture(2);
    await basePrisma.productBatch.update({ where: { id: f.batch.id },
      data: { expiryDate: new Date('2001-10-06T04:00:00.000Z') } });
    const before = await saleState(f);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2001-10-05T15:59:59.999Z'));
    await expect(checkout(f)).rejects.toMatchObject({
      statusCode: 409, errorCode: 'CONFLICT', message: '批次、庫位或保留狀態已變更，請重新確認',
    });
    expect(await saleState(f)).toEqual(before);
  });

  // PostgreSQL revalidates expiry with clock_timestamp(), independent of the
  // app's fake Date. The positive controls must reach allocation first. Preserve
  // the same one-millisecond Taipei boundary as the original fixture.
  it.each(['POS', 'order'] as const)('rolls back %s after the last allocation crosses the local expiry boundary', async writer => {
    const f = await fixture(2);
    await basePrisma.productBatch.update({ where: { id: f.batch.id },
      data: { expiryDate: new Date('2098-10-06T04:00:00.000Z') } });
    const before = await saleState(f);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2098-10-05T15:59:59.999Z'));
    race.afterAllocation = () => { vi.setSystemTime(new Date('2098-10-05T16:00:00.000Z')); };
    const outcome = writer === 'POS' ? checkout(f) : order(f);
    await expect(outcome).rejects.toMatchObject({
      statusCode: 409, errorCode: writer === 'POS' ? 'SHIFT_CROSSED_MIDNIGHT' : 'SALE_BATCH_EXPIRED',
    });
    expect(race.allocationWrites).toBe(1);
    expect(await saleState(f)).toEqual(before);
  });

  it('retains the original POS response when replayed on the expiry day', async () => {
    const f = await fixture(2);
    await basePrisma.productBatch.update({ where: { id: f.batch.id },
      data: { expiryDate: new Date('2098-10-06T04:00:00.000Z') } });
    const commandId = randomUUID();
    const submit = () => inTenant(f, () => CheckoutService.checkout({
      commandId, shiftId: f.shift.id, paymentMethod: 'CASH',
      cartItems: [{ productId: f.product.id, quantity: 1 }],
    }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2098-10-05T15:59:59.999Z'));
    const original = await submit();
    const before = await saleState(f);
    vi.setSystemTime(new Date('2098-10-05T16:00:00.000Z'));
    expect(await submit()).toEqual(original);
    expect(await saleState(f)).toEqual(before);
    expect(race.allocationWrites).toBe(1);
  });

  it.each(['totalSpent', 'purchaseCount'] as const)('bounds the CRM %s increment inside the stock transaction', async field => {
    const f = await fixture(2);
    await basePrisma.customer.update({ where: { id: f.customer.id }, data: { [field]: 2_147_483_647 } });
    const before = await saleState(f);
    await expect(order(f)).rejects.toMatchObject({ statusCode: 422, errorCode: 'ORDER_AMOUNT_UNREPRESENTABLE' });
    expect(await saleState(f)).toEqual(before);
  });

  it('keeps the four-place sale exact or rolls back every write when an integer CRM aggregate cannot represent it', async () => {
    const f = await fixture(12);
    const where = { tenantId: f.tenantId };
    await basePrisma.product.update({ where: { id: f.product.id }, data: { retailPrice: '0.1000' } });
    const before = await saleState(f);
    await expect(order(f, [1, 2])).rejects.toMatchObject({ statusCode: 422, errorCode: 'ORDER_AMOUNT_UNREPRESENTABLE' });
    expect(await saleState(f)).toEqual(before);
    const saved = await order(f, [1, 2, 7]);
    expect(saved.totalAmount.toString()).toBe('1');
    expect(saved.items.map(row => row.unitPrice.toString())).toEqual(['0.1','0.1','0.1']);
    expect((await basePrisma.customer.findUniqueOrThrow({ where: { id: f.customer.id } })))
      .toMatchObject({ totalSpent: 1, purchaseCount: 1 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(2);
    expect(await basePrisma.order.count({ where })).toBe(1);
    expect(await basePrisma.interaction.count({ where })).toBe(1);
  });
  it.each(['POS', 'order'] as const)('persists an actual two-lot split for %s and reads it through a fresh DB client', async (writer) => {
    const f = await fixture(4);
    await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { quantity: 2 } });
    const second = await basePrisma.productBatch.create({ data: {
      tenantId: f.tenantId, productId: f.product.id, batchNumber: 'LOT-2',
      expiryDate: new Date('2099-02-01'), status: 'RELEASED', quantity: 2, costPrice: 40,
    } });
    await seedOpeningBalances(basePrisma, f.tenantId, f.product.id);
    const sale = await (writer === 'POS' ? checkout(f, [3]) : order(f, [3]));
    const freshClient = new PrismaClient();
    try {
      const allocations = await freshClient.saleBatchAllocation.findMany({
        where: { tenantId: f.tenantId, orderId: sale.id }, orderBy: { expiryDateAtSale: 'asc' },
        include: { movement: true, orderItem: true },
      });
      expect(allocations.map(({ batchId, quantity }) => ({ batchId, quantity }))).toEqual([
        { batchId: f.batch.id, quantity: 2 }, { batchId: second.id, quantity: 1 },
      ]);
      expect(allocations.every((a) => a.orderItemId === sale.items[0].id && a.movement.referenceId === sale.id && a.movement.quantity === 3)).toBe(true);
    } finally { await freshClient.$disconnect(); }
    const detail = await inTenant(f, () => writer === 'POS' ? CheckoutService.getOrderById(sale.id) : OrderService.getOrderById(sale.id));
    expect(detail.items[0].batchAllocations).toHaveLength(2);
    const lot = await inTenant(f, () => ProductBatchService.getById(second.id));
    expect(lot.saleAllocations).toMatchObject([{ orderId: sale.id, quantity: 1 }]);
    expect(lot._count.saleAllocations).toBe(1);
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
    expect((await basePrisma.productBatch.aggregate({ where: { tenantId: f.tenantId }, _sum: { quantity: true } }))._sum.quantity).toBe(1);
  });

  it.each(['POS', 'order'] as const)('skips expired, expiry-day, quarantined and blocked batches for %s', async (writer) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T00:00:00Z'));
    const f = await fixture(5);
    await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { quantity: 1 } });
    await basePrisma.productBatch.createMany({ data: [
      { batchNumber: 'EXPIRED', expiryDate: new Date('2026-10-05T00:00:00Z'), status: 'RELEASED' as const },
      { batchNumber: 'TODAY', expiryDate: new Date('2026-10-06T15:00:00Z'), status: 'RELEASED' as const },
      { batchNumber: 'ISOLATED', expiryDate: new Date('2026-10-07T00:00:00Z'), status: 'QUARANTINE' as const },
      { batchNumber: 'BLOCKED', expiryDate: new Date('2026-10-08T00:00:00Z'), status: 'BLOCKED' as const },
    ].map((lot) => ({ ...lot, tenantId: f.tenantId, productId: f.product.id, quantity: 1, costPrice: 40 })) });
    await seedOpeningBalances(basePrisma, f.tenantId, f.product.id);
    const sale = await (writer === 'POS' ? checkout(f) : order(f));
    expect(await basePrisma.saleBatchAllocation.findMany({ where: { orderId: sale.id } })).toMatchObject([{ batchId: f.batch.id, quantity: 1 }]);
    expect((await basePrisma.productBatch.aggregate({ where: { productId: f.product.id }, _sum: { quantity: true } }))._sum.quantity).toBe(4);
  });

  it.each(['QUARANTINE', 'BLOCKED', 'EXPIRED', 'TODAY'] as const)('rejects %s-only stock without leaving any sale writes', async (state) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T00:00:00Z'));
    const f = await fixture(2);
    await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: {
      ...(state === 'QUARANTINE' || state === 'BLOCKED' ? { status: state } : {
        expiryDate: new Date(state === 'EXPIRED' ? '2026-10-05T00:00:00Z' : '2026-10-06T15:59:59Z'),
      }),
    } });
    await expect(checkout(f)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('無足夠可出庫批次') });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(2);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('stops expiry-day stock at Taipei midnight rather than UTC midnight', async () => {
    // The DB also enforces real expiry. Keep the positive control in the future.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2098-10-05T15:59:59Z'));
    expect(saleExpiryCutoff().toISOString()).toBe('2098-10-05T16:00:00.000Z');
    const f = await fixture(2);
    await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { expiryDate: new Date('2098-10-06T04:00:00Z') } });
    await checkout(f);
    vi.setSystemTime(new Date('2098-10-05T16:00:00Z'));
    expect(saleExpiryCutoff().toISOString()).toBe('2098-10-06T16:00:00.000Z');
    await expect(order(f)).rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
  });

  it.each(['quarantine', 'midnight'] as const)('rechecks %s eligibility after selection', async (change) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T15:59:59Z'));
    const f = await fixture(2);
    await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { expiryDate: new Date('2026-10-06T04:00:00Z') } });
    race.batchProductId = f.product.id;
    race.beforeBatchDebit = async () => {
      if (change === 'quarantine') await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { status: 'QUARANTINE' } });
      else vi.setSystemTime(new Date('2026-10-05T16:00:00Z'));
    };
    await expect(checkout(f)).rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(2);
    expect(await basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it.each(['POS', 'order'] as const)('rolls back %s stock, order, movements and the first allocation when the next allocation fails', async (writer) => {
    const f = await fixture(2);
    race.allocationWrites = 0;
    race.failAllocationAfter = 1;
    await expect(writer === 'POS' ? checkout(f, [1, 1]) : order(f, [1, 1])).rejects.toThrow('allocation persistence failure');
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(2);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('defaults unreviewed batches to quarantine and rejects unknown/month-only expiry inputs', async () => {
    const f = await fixture(1);
    const created = await inTenant(f, () => ProductBatchService.create({
      productId: f.product.id, batchNumber: 'UNREVIEWED', expiryDate: '2099-02-01T00:00:00Z', quantity: 1, costPrice: 40,
    }));
    expect(created.status).toBe('QUARANTINE');
    for (const expiryDate of ['2026-10', '', 'unknown']) {
      expect(createProductBatchSchema.body.safeParse({ productId: f.product.id, batchNumber: 'BAD-DATE', expiryDate, quantity: 1, costPrice: 40 }).success).toBe(false);
    }
  });

  it('preserves referenced zero-stock batches and enforces allocation references and positive quantities in PostgreSQL', async () => {
    const f = await fixture(1);
    const other = await fixture(1);
    await checkout(f);
    const allocation = await basePrisma.saleBatchAllocation.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    await expect(inTenant(f, () => ProductBatchService.delete(f.batch.id))).rejects.toMatchObject({ statusCode: 400 });
    await expect(basePrisma.productBatch.delete({ where: { id: f.batch.id } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(basePrisma.saleBatchAllocation.create({ data: { ...allocation, id: randomUUID(), batchId: other.batch.id } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(basePrisma.saleBatchAllocation.update({ where: { id: allocation.id }, data: { quantity: 0 } })).rejects.toBeDefined();
    await expect(inTenant(other, () => ProductBatchService.getById(f.batch.id))).rejects.toMatchObject({ statusCode: 404 });
  });

  it('warns before expiry through day 30 and omits zero stock and day 31', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T00:00:00Z'));
    const f = await fixture(1);
    await basePrisma.productBatch.createMany({ data: [
      { batchNumber: 'DAY30', expiryDate: new Date('2026-11-05T15:59:59Z'), quantity: 1 },
      { batchNumber: 'DAY31', expiryDate: new Date('2026-11-05T16:00:00Z'), quantity: 1 },
      { batchNumber: 'ZERO', expiryDate: new Date('2026-10-07T00:00:00Z'), quantity: 0 },
    ].map((lot) => ({ ...lot, productId: f.product.id, tenantId: f.tenantId, costPrice: 40 })) });
    expect((await inTenant(f, () => ProductBatchService.getAll({ expiringSoon: true }))).map((batch) => batch.batchNumber)).toEqual(['DAY30']);
  });
});

afterAll(() => basePrisma.$disconnect());

describe('Refund registration does not receive physical stock (real PostgreSQL)', () => {
  it('does not register a refund for an uncollected general order with a real sale allocation', async () => {
    const f = await fixture(2);
    const created = await order(f);
    const completed = await inTenant(f, () => OrderService.updateStatus(created.id, 'completed'));
    expect(completed).toMatchObject({ orderNumber: null, shiftId: null, paymentStatus: 'unpaid' });
    const where = { tenantId: f.tenantId, orderId: created.id };
    expect(await basePrisma.saleBatchAllocation.count({ where })).toBe(1);
    expect(await basePrisma.orderPayment.count({ where })).toBe(0);
    const before = await saleState(f);
    await expect(inTenant(f, () => CheckoutService.refundOrder(created.id, '未收款'))).rejects.toMatchObject({ statusCode: 409 });
    expect(await saleState(f)).toEqual(before);
    expect(await basePrisma.refundFact.count({ where })).toBe(0);
  });

  it.each([false, true])('rechecks the first policy activation while a v1 refund waits for the order (revoked=%s)', async revoked => {
    const { grantFixtureRole } = await import('./helpers/live-role-fixture');
    const { changePolicy } = await import('../modules/store-policy/public');
    const { proposalDefaults } = await import('../modules/store-policy/rules');
    const f = await fixture(3);
    const scope = { tenantId: f.tenantId, storeId: f.tenantId, actorId: f.shift.staffId };
    const owner = <T>(action: () => Promise<T>) =>
      tenantContext.run({ ...scope, plan: 'pro', passwordAuthenticated: true }, action);
    await grantFixtureRole(basePrisma, f.tenantId, scope.actorId, ['manage:pos']);
    await basePrisma.$executeRaw`INSERT INTO store_policy_officers (tenant_id,store_id,actor_id,office,source)
      VALUES (${scope.tenantId},${scope.storeId},${scope.actorId},'OWNER','synthetic refund transition')`;
    const proposalId = randomUUID();
    const reason = 'Synthetic first activation';
    await owner(() => changePolicy(scope, { id: proposalId, kind: 'PROPOSE', expectedRevision: 0, reason, rules: proposalDefaults }));
    // Merely proposing a policy does not disable an otherwise valid legacy refund.
    const control = await checkout(f);
    const sale = await checkout(f);
    await expect(owner(() => CheckoutService.refundOrder(control.id, reason))).resolves.toMatchObject({ status: 'refunded' });
    const before = await saleState(f);
    let response: Promise<unknown> | undefined;
    try {
      await basePrisma.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
        await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '4s'`;
        const [blocker] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid
          FROM orders WHERE tenant_id=${scope.tenantId} AND id=${sale.id} FOR UPDATE`;
        response = owner(() => CheckoutService.refundOrder(sale.id, reason))
          .then(receipt => ({ receipt }), (error: unknown) => ({ error }));
        // Wait for a real row-lock conflict in this fixture's own database.
        // No mock clock, injected result or arbitrary delay determines order.
        let waiting = false;
        for (let attempt = 0; !waiting && attempt < 80; ++attempt) {
          const [locks] = await tx.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
            SELECT FROM pg_locks l WHERE NOT l.granted AND ${blocker.pid}::int = ANY(pg_blocking_pids(l.pid))
          ) AS waiting`;
          waiting = locks.waiting;
          if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(waiting).toBe(true);
        await owner(() => changePolicy(scope, { id: randomUUID(), kind: 'ACTIVATE', proposalId, expectedRevision: 1, reason }));
        if (revoked) {
          await owner(() => changePolicy(scope, { id: randomUUID(), kind: 'REVOKE', proposalId, expectedRevision: 2, reason }));
        }
      });
      expect(await response).toMatchObject({ error: { statusCode: 409, errorCode: 'VERSIONED_REFUND_REQUIRED' } });
      expect(await saleState(f)).toEqual(before);
      expect(await basePrisma.refundFact.count({ where: { tenantId: f.tenantId } })).toBe(0);
    } finally {
      await response;
    }
  });

  it('keeps product, lot, OUT movements and allocations unchanged after a money-only refund', async () => {
    const f = await fixture(2);
    const sale = await checkout(f);
    const originalAllocations = await basePrisma.saleBatchAllocation.findMany({ where: { orderId: sale.id } });
    const originalMovements = await basePrisma.inventoryTransaction.findMany({ where: { referenceId: sale.id } });
    const refund = await inTenant(f, () => CheckoutService.refundOrder(sale.id, '顧客取消，未收到退回商品'));
    expect(refund.status).toBe('refunded');
    expect(refund.discountNote).toContain('[退款]');
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(1);
    expect(await basePrisma.saleBatchAllocation.findMany({ where: { orderId: sale.id } })).toEqual(originalAllocations);
    expect(await basePrisma.inventoryTransaction.findMany({ where: { referenceId: sale.id } })).toEqual(originalMovements);
  });

  it('rejects repeat refunds without adding stock or replacing the first reason and original discount note', async () => {
    const f = await fixture(2);
    const sale = await checkout(f);
    await basePrisma.order.update({ where: { id: sale.id }, data: { discountNote: '會員折扣理由' } });
    await inTenant(f, () => CheckoutService.refundOrder(sale.id, '第一次退款'));
    await expect(inTenant(f, () => CheckoutService.refundOrder(sale.id, '第二次重試'))).rejects.toMatchObject({ statusCode: 400 });
    const stored = await basePrisma.order.findUniqueOrThrow({ where: { id: sale.id } });
    expect(stored.discountNote).toBe('會員折扣理由\n[退款] 第一次退款');
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where: { referenceId: sale.id, type: 'IN' } })).toBe(0);
  });

  it('allows only one concurrent refund status transition after both read completed', async () => {
    const f = await fixture(2);
    const sale = await checkout(f);
    race.refundOrderId = sale.id;
    race.arrivals = 0;
    race.gate = new Promise<void>((resolve) => { race.release = resolve; });
    const results = await Promise.allSettled(['退款一', '退款二'].map((reason) => inTenant(f, () => CheckoutService.refundOrder(sale.id, reason))));
    expect(race.arrivals).toBe(2);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where: { referenceId: sale.id, type: 'IN' } })).toBe(0);
  }, 15000);

  it('does not fabricate stock receipt or allocations for a historical untraceable order', async () => {
    const f = await fixture(2);
    const historical = await basePrisma.order.create({ data: {
      tenantId: f.tenantId, customerId: f.customer.id, status: 'completed', totalAmount: 100,
      items: { create: { productId: f.product.id, quantity: 1, unitPrice: 100 } },
    } });
    await inTenant(f, () => CheckoutService.refundOrder(historical.id));
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect(await basePrisma.inventoryTransaction.count({ where: { referenceId: historical.id } })).toBe(0);
    expect(await basePrisma.saleBatchAllocation.count({ where: { orderId: historical.id } })).toBe(0);
  });

  it('rejects a refund from another tenant', async () => {
    const f = await fixture(2);
    const other = await fixture(2);
    const sale = await checkout(f);
    await expect(inTenant(other, () => CheckoutService.refundOrder(sale.id))).rejects.toMatchObject({ statusCode: 404 });
    expect((await basePrisma.order.findUniqueOrThrow({ where: { id: sale.id } })).status).toBe('completed');
  });

  it.each(['pending', 'cancelled'])('rejects refunding %s orders without changing stock', async (status) => {
    const f = await fixture(2);
    const sale = await checkout(f);
    await basePrisma.order.update({ where: { id: sale.id }, data: { status } });
    await expect(inTenant(f, () => CheckoutService.refundOrder(sale.id))).rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
  });
});

describe('Sales stock safety (real PostgreSQL)', () => {
  it.each(['POS', 'order'] as const)('rejects aggregate duplicate demand in %s without partial writes', async (writer) => {
    const f = await fixture(3);
    await expect(writer === 'POS' ? checkout(f, [2, 2]) : order(f, [2, 2]))
      .rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(3);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(3);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it.each(['POS', 'order'] as const)('allows only one buyer of the last unit when POS races %s', async (other) => {
    const f = await fixture(1);
    race.productId = f.product.id;
    race.arrivals = 0;
    race.gate = new Promise<void>((resolve) => { race.release = resolve; });
    const results = await Promise.allSettled([checkout(f), other === 'POS' ? checkout(f) : order(f)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({ reason: { statusCode: 400 } });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(0);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(1);
  }, 15000);

  it('shares batch availability between duplicate POS lines while preserving discounts', async () => {
    const f = await fixture(4);
    await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { quantity: 2 } });
    const secondBatch = await basePrisma.productBatch.create({ data: {
      tenantId: f.tenantId, productId: f.product.id, batchNumber: 'LOT-2',
      expiryDate: new Date('2099-02-01'), quantity: 2, costPrice: 40,
      status: 'RELEASED',
    } });
    await seedOpeningBalances(basePrisma, f.tenantId, f.product.id);
    const result = await inTenant(f, () => CheckoutService.checkout({
    commandId: randomUUID(),
      shiftId: f.shift.id, paymentMethod: 'CASH', orderDiscountAmount: 0,
      cartItems: [
        { productId: f.product.id, quantity: 2, discountRate: 0 },
        { productId: f.product.id, quantity: 2, discountRate: 50 },
      ],
    }));
    expect(result.items.map((item) => item.discountRate)).toEqual([0, 50]);
    expect(Number(result.totalAmount)).toBe(300);
    for (const batchId of [f.batch.id, secondBatch.id]) {
      expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: batchId } })).quantity).toBe(0);
    }
  });

  it('rolls back stock, batches and movements when order creation fails', async () => {
    const f = await fixture(2);
    await expect(inTenant(f, () => CheckoutService.checkout({
    commandId: randomUUID(),
      shiftId: f.shift.id, salesStaffId: randomUUID(), paymentMethod: 'CASH', orderDiscountAmount: 0,
      cartItems: [{ productId: f.product.id, quantity: 1, discountRate: 0 }],
    }))).rejects.toBeDefined();
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(2);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('rolls back product stock when batches cannot cover the sale', async () => {
    const f = await fixture(2);
    await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { quantity: 0 } });
    await expect(checkout(f)).rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('rejects a batch changed after selection without overwriting its new quantity', async () => {
    const f = await fixture(2);
    race.batchProductId = f.product.id;
    race.beforeBatchDebit = async () => {
      await basePrisma.productBatch.update({ where: { id: f.batch.id }, data: { quantity: 0 } });
    };
    await expect(checkout(f)).rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(0);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('rolls back an earlier product debit if a later product has insufficient stock', async () => {
    const f = await fixture(2);
    const second = await basePrisma.product.create({ data: {
      tenantId: f.tenantId, sku: 'SCARCE', name: 'Scarce product', retailPrice: 50, costPrice: 20, stockQuantity: 0,
    } });
    const [available, unavailable] = [f.product.id, second.id].sort();
    await basePrisma.product.update({ where: { id: available }, data: { stockQuantity: 2 } });
    await basePrisma.product.update({ where: { id: unavailable }, data: { stockQuantity: 0 } });
    await expect(inTenant(f, () => OrderService.createOrder({
      customerId: f.customer.id,
      items: [unavailable, available].map((productId) => ({ productId, quantity: 1 })),
    }))).rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: available } })).stockQuantity).toBe(2);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it.each([0, -1, 1.5, 2_147_483_648])('rejects invalid service-level quantity %s', async (quantity) => {
    const f = await fixture(2);
    await expect(order(f, [quantity])).rejects.toMatchObject({ statusCode: 400 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(2);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('rejects a product from another tenant without debiting either tenant', async () => {
    const f = await fixture(2);
    const other = await fixture(2);
    await expect(inTenant(f, () => OrderService.createOrder({
      customerId: f.customer.id, items: [{ productId: other.product.id, quantity: 1 }],
    }))).rejects.toMatchObject({ statusCode: 404 });
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: other.product.id } })).stockQuantity).toBe(2);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('locks multiple products consistently even when carts use opposite order', async () => {
    const f = await fixture(2);
    const second = await basePrisma.product.create({ data: {
      tenantId: f.tenantId, sku: 'SECOND', name: 'Second product', retailPrice: 50, costPrice: 20, stockQuantity: 2,
    } });
    await basePrisma.productBatch.create({ data: {
      tenantId: f.tenantId, productId: second.id, batchNumber: 'LOT-SECOND',
      expiryDate: new Date('2099-01-01'), quantity: 2, costPrice: 20,
      status: 'RELEASED',
    } });
    await seedOpeningBalances(basePrisma, f.tenantId, second.id);
    race.productId = [f.product.id, second.id].sort()[0];
    race.arrivals = 0;
    race.gate = new Promise<void>((resolve) => { race.release = resolve; });
    await Promise.all([
      [f.product.id, second.id], [second.id, f.product.id],
    ].map((productIds) => inTenant(f, () => CheckoutService.checkout({
    commandId: randomUUID(),
      shiftId: f.shift.id, paymentMethod: 'CASH', orderDiscountAmount: 0,
      cartItems: productIds.map((productId) => ({ productId, quantity: 1, discountRate: 0 })),
    }))));
    for (const productId of [f.product.id, second.id]) {
      expect((await basePrisma.product.findUniqueOrThrow({ where: { id: productId } })).stockQuantity).toBe(0);
      expect(await basePrisma.productBatch.aggregate({ where: { productId }, _sum: { quantity: true } }))
        .toMatchObject({ _sum: { quantity: 0 } });
    }
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(2);
  }, 15000);
});
