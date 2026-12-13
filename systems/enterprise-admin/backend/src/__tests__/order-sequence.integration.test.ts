import { seedOpeningBalances } from './helpers/stock-opening';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';

// No ambient DB fallback. The Actions harness first proves ownership and an
// empty dedicated service. Never use this opt-in with business data.
const databaseUrl = process.env.ORDER_SEQUENCE_DATABASE_URL;
const expectedUrl = 'postgresql://test@127.0.0.1:55436/checkout_order_sequence_ci';
if (databaseUrl && (databaseUrl !== expectedUrl || process.env.DATABASE_URL !== databaseUrl)) {
  throw new Error('Order sequence tests require the exact isolated fixture database');
}
const fault = vi.hoisted(() => ({
  failAllocation: false, barrier: false, arrivals: 0,
  release: () => {}, gate: Promise.resolve(),
}));
vi.mock('../lib/prisma', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/prisma')>();
  return { ...actual, prisma: actual.prisma.$extends({ query: {
    orderNumberCounter: { async createMany({ args, query }) {
      if (fault.barrier) {
        if (++fault.arrivals === 2) fault.release();
        await fault.gate;
      }
      return query(args);
    } },
    saleBatchAllocation: { async createMany({ args, query }) {
      const result = await query(args);
      if (fault.failAllocation) throw new Error('Synthetic allocation failure after number allocation');
      return result;
    } },
  } }) };
});
// Acquire the disposable child DB after the unchanged guard and before any
// application module constructs its Prisma client.
if (databaseUrl) {
  const { ownPostingDatabase } = await import('./helpers/owned-posting-database');
  await ownPostingDatabase();
}
const { basePrisma } = await import('../lib/prisma');
const { tenantContext } = await import('../lib/tenant.context');
const { CheckoutService } = await import('../modules/pos/checkout.service');
const { orderWire, readTodayOrders } = await import('../modules/orders/public');
const { CheckoutCommandService } = await import('../modules/pos/checkout-command.service');

async function fixture() {
  const tenantId = randomUUID();
  await basePrisma.tenant.create({ data: { id: tenantId, name: 'Synthetic number test', slug: tenantId } });
  const staff = await basePrisma.user.create({ data: {
    tenantId, email: `${tenantId}@sequence.test`, fullName: 'Synthetic cashier', passwordHash: 'not-a-login-hash',
  } });
  await basePrisma.customer.create({ data: { tenantId, phone: 'WALK_IN' } });
  const shift = await basePrisma.shift.create({ data: { tenantId, staffId: staff.id } });
  const products = [];
  for (let i = 0; i < 2; i++) {
    const product = await basePrisma.product.create({ data: {
      tenantId, sku: `SEQ-${i}`, name: 'Synthetic product', retailPrice: 100, costPrice: 40, stockQuantity: 10,
    } });
    await basePrisma.productBatch.create({ data: {
      tenantId, productId: product.id, batchNumber: `SYNTHETIC-${i}`, expiryDate: new Date('2099-01-01'),
      quantity: 10, costPrice: 40, status: 'RELEASED',
    } });
    await seedOpeningBalances(basePrisma, tenantId, product.id);
    products.push(product);
  }
  const payload = (index = 0) => ({
    commandId: randomUUID(), shiftId: shift.id, paymentMethod: 'CASH' as const,
    orderDiscountAmount: 0, cartItems: [{ productId: products[index].id, quantity: 1, discountRate: 0 }],
  });
  return { tenantId, shift, products, payload };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function inTenant<T>(f: Fixture, run: () => T) { return tenantContext.run({ tenantId: f.tenantId, plan: 'pro' }, run); }
const clock = () => new Date('2026-10-08T16:00:00.000Z');
function barrier() { fault.barrier = true; fault.arrivals = 0; fault.gate = new Promise<void>(resolve => { fault.release = resolve; }); }

afterEach(() => {
  fault.release(); fault.barrier = false; fault.failAllocation = false;
});
afterAll(async () => { await basePrisma.$disconnect(); });

describe.skipIf(!databaseUrl)('Taipei order sequence (real PostgreSQL)', () => {
  it('allocates distinct numbers to simultaneous different commands on different stock', async () => {
    const f = await fixture(); barrier();
    const orders = await Promise.all([0, 1].map(i => inTenant(f, () => CheckoutService.checkout(f.payload(i), clock))));
    expect(orders.map(order => order.orderNumber).sort()).toEqual(['POS-20261009-00001', 'POS-20261009-00002']);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(2);
  });

  it('separates simultaneous commands on opposite sides of Taipei midnight', async () => {
    const f = await fixture(); barrier();
    const instants = ['2026-10-08T15:59:59.999Z', '2026-10-08T16:00:00.000Z'];
    const orders = await Promise.all(instants.map((instant, i) => inTenant(f, () => CheckoutService.checkout(f.payload(i), () => new Date(instant)))));
    expect(orders.map(order => order.orderNumber)).toEqual(['POS-20261008-00001', 'POS-20261009-00001']);
    expect(orders.map(order => order.businessDate)).toEqual(['2026-10-08T00:00:00.000Z', '2026-10-09T00:00:00.000Z']);
  });

  it('reads the numbering date after earlier stock work instead of freezing arrival time', async () => {
    const f = await fixture(); let reads = 0;
    const advancingClock = () => new Date(++reads <= 2 ? '2026-10-08T15:59:59.999Z' : '2026-10-08T16:00:00.000Z');
    const order = await inTenant(f, () => CheckoutService.checkout(f.payload(), advancingClock));
    expect(order.orderNumber).toBe('POS-20261009-00001');
    expect(order.businessDate).toBe('2026-10-09T00:00:00.000Z');
    // Two stock reads, the numbering day, then a last check before commit.
    expect(reads).toBe(4);

    // Crossing *after* numbering must roll back the sale, not reuse a stale day.
    const late = await fixture(); const dto = late.payload(); let lateReads = 0;
    const lateClock = () => new Date(++lateReads <= 3 ? '2026-10-08T15:59:59.999Z' : '2026-10-08T16:00:00.000Z');
    await expect(inTenant(late, () => CheckoutService.checkout(dto, lateClock)))
      .rejects.toMatchObject({ statusCode: 409, errorCode: 'SHIFT_CROSSED_MIDNIGHT' });
    const where = { tenantId: late.tenantId };
    for (const count of await Promise.all([
      basePrisma.orderNumberCounter.count({ where }), basePrisma.order.count({ where }),
      basePrisma.orderPayment.count({ where }), basePrisma.checkoutCommand.count({ where }),
      basePrisma.inventoryTransaction.count({ where }), basePrisma.saleBatchAllocation.count({ where }),
    ])) expect(count).toBe(0);
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: late.products[0].id } })).stockQuantity).toBe(10);
    expect((await basePrisma.productBatch.findFirstOrThrow({ where: { ...where, productId: late.products[0].id } })).quantity).toBe(10);
    const retried = await inTenant(late, () => CheckoutService.checkout(dto, clock));
    expect(retried.orderNumber).toBe('POS-20261009-00001');
    expect(retried.businessDate).toBe('2026-10-09T00:00:00.000Z');
  });

  it('replays the immutable number after midnight and changed price and closed shift', async () => {
    const f = await fixture(); const dto = f.payload();
    const original = await inTenant(f, () => CheckoutService.checkout(dto, clock));
    await basePrisma.shift.update({ where: { id: f.shift.id }, data: { status: 'CLOSED' } });
    await basePrisma.product.update({ where: { id: f.products[0].id }, data: { retailPrice: 900 } });
    const replay = await inTenant(f, () => CheckoutService.checkout(dto, () => { throw new Error('Replay must not read the clock'); }));
    expect(replay).toEqual(original);
    expect((await inTenant(f, () => CheckoutCommandService.getResult(dto.commandId))).result).toEqual(original);
    const fresh = new PrismaClient();
    try {
      expect(await fresh.orderNumberCounter.findMany({ where: { tenantId: f.tenantId } })).toHaveLength(1);
      expect((await fresh.orderNumberCounter.findFirstOrThrow({ where: { tenantId: f.tenantId } })).lastSequence).toBe(1);
    } finally { await fresh.$disconnect(); }
  });

  it('rolls back a claimed number and all sale effects on late failure', async () => {
    const f = await fixture(); const dto = f.payload(); fault.failAllocation = true;
    await expect(inTenant(f, () => CheckoutService.checkout(dto, clock))).rejects.toThrow('Synthetic allocation failure');
    for (const count of await Promise.all([
      basePrisma.orderNumberCounter.count({ where: { tenantId: f.tenantId } }),
      basePrisma.order.count({ where: { tenantId: f.tenantId } }),
      basePrisma.checkoutCommand.count({ where: { tenantId: f.tenantId } }),
      basePrisma.orderPayment.count({ where: { tenantId: f.tenantId } }),
      basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } }),
      basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } }),
    ])) expect(count).toBe(0);
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.products[0].id } })).stockQuantity).toBe(10);
    expect((await basePrisma.productBatch.findFirstOrThrow({ where: { tenantId: f.tenantId, productId: f.products[0].id } })).quantity).toBe(10);
    fault.failAllocation = false;
    expect((await inTenant(f, () => CheckoutService.checkout(dto, clock))).orderNumber).toBe('POS-20261009-00001');
  });

  it('allows 99999 once then explicitly rejects overflow without rollback gaps or wrapping', async () => {
    const f = await fixture();
    await basePrisma.orderNumberCounter.create({ data: { tenantId: f.tenantId, businessDate: new Date('2026-10-09'), lastSequence: 99998 } });
    expect((await inTenant(f, () => CheckoutService.checkout(f.payload(), clock))).orderNumber).toBe('POS-20261009-99999');
    await expect(inTenant(f, () => CheckoutService.checkout(f.payload(1), clock))).rejects.toMatchObject({ errorCode: 'ORDER_SEQUENCE_EXHAUSTED' });
    expect((await basePrisma.orderNumberCounter.findFirstOrThrow({ where: { tenantId: f.tenantId } })).lastSequence).toBe(99999);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.checkoutCommand.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.products[1].id } })).stockQuantity).toBe(10);
  });

  it('isolates counters and permits the same printed number in different tenants', async () => {
    const a = await fixture(); const b = await fixture();
    const results = await Promise.all([a, b].map(f => inTenant(f, () => CheckoutService.checkout(f.payload(), clock))));
    expect(results.map(order => order.orderNumber)).toEqual(['POS-20261009-00001', 'POS-20261009-00001']);
  });

  it('database uniqueness rejects another order with the same tenant and number', async () => {
    const f = await fixture();
    const order = await inTenant(f, () => CheckoutService.checkout(f.payload(), clock));
    await expect(basePrisma.order.create({ data: {
      tenantId: f.tenantId, customerId: order.customerId, orderNumber: order.orderNumber, totalAmount: 0,
    } })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('fresh FEFO checks reject an expiring batch after the injected clock crosses midnight', async () => {
    const f = await fixture();
    await basePrisma.productBatch.updateMany({ where: { tenantId: f.tenantId }, data: { expiryDate: new Date('2026-10-10T00:00:00+08:00') } });
    let reads = 0;
    const crossingClock = () => new Date(++reads === 1 ? '2026-10-09T15:59:59.999Z' : '2026-10-09T16:00:00.000Z');
    await expect(inTenant(f, () => CheckoutService.checkout(f.payload(), crossingClock))).rejects.toMatchObject({ statusCode: 400 });
    expect(reads).toBe(2);
    expect(await basePrisma.orderNumberCounter.count({ where: { tenantId: f.tenantId } })).toBe(0);
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.products[0].id } })).stockQuantity).toBe(10);
  });

  it('reads persisted today orders at both Taipei midnight boundaries', async () => {
    const f = await fixture();
    const customer = await basePrisma.customer.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    const instants = [
      '2026-10-10T15:59:59.999Z', // immediately before start
      '2026-10-10T16:00:00.000Z', // inclusive start
      '2026-10-11T15:59:59.999Z', // immediately before end
      '2026-10-11T16:00:00.000Z', // exclusive end / next day's start
    ];
    const rows = [];
    for (const [index, instant] of instants.entries()) {
      rows.push(await basePrisma.order.create({ data: {
        tenantId: f.tenantId, customerId: customer.id, shiftId: f.shift.id,
        totalAmount: 100, status: index === 2 ? 'refunded' : 'completed',
        createdAt: new Date(instant),
        // Historical orders with no businessDate must still be selected by createdAt.
        items: { create: { productId: f.products[0].id, quantity: 1, unitPrice: 100 } },
      } }));
    }
    const stored = await basePrisma.order.findMany({
      where: { tenantId: f.tenantId }, orderBy: { createdAt: 'asc' },
    });
    expect(stored.map(row => row.createdAt.toISOString())).toEqual(instants);
    expect(stored.every(row => row.businessDate === null)).toBe(true);

    for (const [instant, expectedIndexes] of [
      [instants[0], [0]], [instants[1], [2, 1]],
      [instants[2], [2, 1]], [instants[3], [3]],
    ] as const) {
      const readClock = vi.fn(() => new Date(instant));
      const result = await inTenant(f, () => CheckoutService.getTodayOrders(undefined, readClock));
      expect(readClock).toHaveBeenCalledTimes(1);
      expect(result.map(row => row.id)).toEqual(expectedIndexes.map(index => rows[index].id));
      expect(result.map(row => row.status)).toEqual(expectedIndexes.map(index => rows[index].status));
      expect(result.every(row => row.items.length === 1)).toBe(true);
      // The private join needs tenantId for scope checks. The controller's
      // validated public projection must preserve the three-field v1 shape.
      const product = { id: f.products[0].id, name: f.products[0].name, sku: f.products[0].sku };
      const reply = inTenant(f, () => readTodayOrders(orderWire(result)));
      expect(reply.data.map(row => row.id)).toEqual(expectedIndexes.map(index => rows[index].id));
      result.forEach((row, index) => {
        expect(row.items[0].product).toEqual({ ...product, tenantId: f.tenantId });
        expect(reply.data[index].items[0].product).toEqual(product);
      });
    }
    expect(await basePrisma.order.findMany({
      where: { tenantId: f.tenantId }, orderBy: { createdAt: 'asc' },
    })).toEqual(stored);
  });

  it('isolates persisted today orders by tenant and optional shift', async () => {
    const a = await fixture(); const b = await fixture();
    const secondShift = await basePrisma.shift.create({ data: { tenantId: a.tenantId, staffId: a.shift.staffId } });
    async function order(f: Fixture, shiftId: string, instant: string) {
      const customer = await basePrisma.customer.findFirstOrThrow({ where: { tenantId: f.tenantId } });
      return basePrisma.order.create({ data: {
        tenantId: f.tenantId, customerId: customer.id, shiftId, totalAmount: 0,
        status: 'pending', createdAt: new Date(instant),
      } });
    }
    const first = await order(a, a.shift.id, '2026-10-10T16:00:00.000Z');
    const second = await order(a, secondShift.id, '2026-10-10T16:00:00.001Z');
    const foreign = await order(b, b.shift.id, '2026-10-10T16:00:00.002Z');
    const readClock = () => new Date('2026-10-10T16:30:00.000Z');
    const read = (f: Fixture, shiftId?: string) => inTenant(f, () => CheckoutService.getTodayOrders(shiftId, readClock));
    expect((await read(a)).map(row => row.id)).toEqual([second.id, first.id]);
    expect((await read(a, a.shift.id)).map(row => row.id)).toEqual([first.id]);
    expect((await read(a, secondShift.id)).map(row => row.id)).toEqual([second.id]);
    expect(await read(a, b.shift.id)).toEqual([]);
    expect((await read(b)).map(row => row.id)).toEqual([foreign.id]);
    expect(await read(b, a.shift.id)).toEqual([]);
  });

});
