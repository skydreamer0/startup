await vi.hoisted(async () => {
  const { ownPostingDatabase } = await import('./helpers/owned-posting-database');
  await ownPostingDatabase();
});
import { grantFixtureRole } from './helpers/live-role-fixture';
import { seedOpeningBalances } from './helpers/stock-opening';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { spawn } from 'node:child_process';

const fault = vi.hoisted(() => ({ stage: '', barrier: false, holdClaim: false, claimed: () => {}, claimReady: Promise.resolve(), arrivals: 0, release: () => {}, gate: Promise.resolve() }));
vi.mock('../lib/prisma', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/prisma')>();
  return { ...actual, prisma: actual.prisma.$extends({ query: { $allModels: { async $allOperations({ model, operation, args, query }) {
    const stage = `${model}.${operation}`;
    if (fault.barrier && stage === 'CheckoutCommand.createMany') {
      if (++fault.arrivals === 2) fault.release();
      await fault.gate;
    }
    const result = await query(args);
    if (fault.holdClaim && stage === 'CheckoutCommand.createMany') { fault.claimed(); await fault.gate; }
    if (fault.stage === stage) throw new Error(`Injected failure after ${stage}`);
    return result;
  } } } }) };
});
import { basePrisma } from '../lib/prisma';
import { tenantContext } from '../lib/tenant.context';
import { CheckoutService } from '../modules/pos/checkout.service';
import { CheckoutCommandService, checkoutPayloadHash } from '../modules/pos/checkout-command.service';
import { checkoutSchema } from '../modules/pos/pos.schema';
import hashVectors from '../../../infrastructure/api/checkout-command-hash-v1.json';
import app from '../app';
import { signAccessToken } from '../lib/jwt';

const activeWorkers = new Set<ReturnType<typeof spawn>>();
async function fixture(quantity = 1) {
  const tenantId = randomUUID();
  await basePrisma.tenant.create({ data: { id: tenantId, name: 'Synthetic command test', slug: tenantId } });
  const staff = await basePrisma.user.create({ data: { tenantId, email: `${tenantId}@command.test`, fullName: 'Synthetic cashier', passwordHash: 'not-a-login-hash' } });
  const customer = await basePrisma.customer.create({ data: { tenantId, phone: 'WALK_IN' } });
  const shift = await basePrisma.shift.create({ data: { tenantId, staffId: staff.id } });
  const product = await basePrisma.product.create({ data: { tenantId, sku: 'COMMAND', name: 'Synthetic product', retailPrice: 100, costPrice: 40, stockQuantity: quantity } });
  const batch = await basePrisma.productBatch.create({ data: { tenantId, productId: product.id, batchNumber: 'SYNTHETIC', expiryDate: new Date('2099-01-01'), quantity, costPrice: 40, status: 'RELEASED' } });
  await seedOpeningBalances(basePrisma, tenantId, product.id);
  await grantFixtureRole(basePrisma, tenantId, staff.id, ['manage:pos']);
  const payload = { commandId: randomUUID(), shiftId: shift.id, paymentMethod: 'CASH' as const, orderDiscountAmount: 0, cartItems: [{ productId: product.id, quantity: 1, discountRate: 0 }], payments: [{ method: 'CASH' as const, amount: 100 }] };
  return { tenantId, staff, customer, shift, product, batch, payload };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function inTenant<T>(f: Fixture, work: () => T) { return tenantContext.run({ tenantId: f.tenantId, plan: 'pro' }, work); }

function commandProcess(f: Fixture, mode: string): Promise<{ code: number | null; signal: string | null; result?: unknown; crashCheckpoint: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/__tests__/helpers/checkout-command.worker.ts', mode], { env: process.env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    activeWorkers.add(child);
    let stdout = ''; let stderr = ''; let crashCheckpoint = false;
    let failure: Error | undefined;
    const stopWithFailure = (error: Error) => {
      failure ??= error;
      try { child.kill('SIGKILL'); } catch { failure = new Error('Owned worker termination failed'); }
    };
    // Keep failure pending until close proves quiescence; timeout cannot pass as a crash.
    const deadline = setTimeout(() => stopWithFailure(new Error('Checkout worker deadline exceeded')), 4000);
    const closeDeadline = setTimeout(() => {
      reject(new Error('Owned checkout worker close not observed; fixture cleanup prohibited'));
    }, 4500);
    child.on('message', (message) => {
      if (mode !== 'crash-before-commit' || crashCheckpoint || !message || typeof message !== 'object'
        || !('stage' in message) || message.stage !== 'before-commit'
        || !('commandId' in message) || message.commandId !== f.payload.commandId) {
        stopWithFailure(new Error('Unexpected checkout worker checkpoint'));
        return;
      }
      crashCheckpoint = true;
      try {
        if (!child.kill('SIGKILL')) failure = new Error('Owned checkout worker kill was not delivered');
      } catch (error) { stopWithFailure(error instanceof Error ? error : new Error('Owned checkout worker kill failed')); }
    });
    child.stdout!.on('data', (data) => { stdout += data.toString(); });
    child.stderr!.on('data', (data) => { stderr += data.toString(); });
    child.on('error', (error) => { failure = error; });
    child.on('close', (code, signal) => {
      clearTimeout(deadline); clearTimeout(closeDeadline); activeWorkers.delete(child);
      if (failure) { reject(failure); return; }
      if (code && mode !== 'crash-before-commit') { reject(new Error(stderr)); return; }
      const line = stdout.split('\n').find((line) => line.startsWith('RESULT:'));
      resolve({ code, signal, crashCheckpoint, result: line ? JSON.parse(line.slice(7)) : undefined });
    });
    child.stdin!.end(JSON.stringify({ tenantId: f.tenantId, payload: f.payload }));
  });
}

async function noSale(f: Fixture, quantity: number) {
  expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(quantity);
  expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(quantity);
  for (const count of await Promise.all([
    basePrisma.checkoutCommand.count({ where: { tenantId: f.tenantId } }), basePrisma.order.count({ where: { tenantId: f.tenantId } }),
    basePrisma.orderPayment.count({ where: { tenantId: f.tenantId } }), basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } }),
    basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } }),
  ])) expect(count).toBe(0);
}

afterEach(async () => {
  fault.release(); fault.stage = ''; fault.barrier = false; fault.holdClaim = false;
  if (activeWorkers.size !== 0) {
    for (const child of activeWorkers) child.kill('SIGKILL');
    throw new Error('Owned checkout worker close not proven; refusing fixture deletion');
  }

});
afterAll(() => basePrisma.$disconnect());

describe('Checkout command recovery (real PostgreSQL)', () => {
  it.each(hashVectors)('$name matches the backend/browser normalization v1 contract', ({ payload, sha256 }) => {
    expect(checkoutPayloadHash(checkoutSchema.body.parse(payload))).toBe(sha256);
  });
  it('returns the same original result to concurrent copies of one command with only one sale', async () => {
    const f = await fixture();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => inTenant(f, () => CheckoutService.checkout(f.payload))));
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    const values = results.flatMap((r) => r.status === 'fulfilled' ? [JSON.parse(JSON.stringify(r.value))] : []);
    expect(values).toHaveLength(6);
    for (const value of values) expect(value).toEqual(values[0]);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.orderPayment.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } })).toBe(1);
  });

  it('replays the original result before changed shift, price, stock and refund checks', async () => {
    const f = await fixture();
    const original = await inTenant(f, () => CheckoutService.checkout(f.payload));
    await basePrisma.shift.update({ where: { id: f.shift.id }, data: { status: 'CLOSED' } });
    await basePrisma.product.update({ where: { id: f.product.id }, data: { retailPrice: 999 } });
    await inTenant(f, () => CheckoutService.refundOrder(original.id, 'Synthetic refund'));
    const replay = await inTenant(f, () => CheckoutService.checkout({ ...f.payload, adminPin: 'never-persist-this' }));
    expect(replay).toEqual(original);
    expect(await inTenant(f, () => CheckoutCommandService.getResult(f.payload.commandId))).toMatchObject({ commandId: f.payload.commandId, status: 'SUCCEEDED', result: original });
    expect(JSON.stringify(await basePrisma.checkoutCommand.findFirst({ where: { tenantId: f.tenantId } }))).not.toContain('never-persist-this');
  });

  it('freezes v1 HTTP checkout, replay, lookup and refund receipt fields across additive migrations', async () => {
    const f = await fixture();
    const token = signAccessToken({ userId: f.staff.id, email: f.staff.email, tenantId: f.tenantId, plan: 'pro', permissions: ['manage:pos'] });
    const pos = '/api/v1/admin/pos';
    const client = request(app);
    const postCheckout = () => client.post(pos + '/checkout').auth(token, { type: 'bearer' }).send(f.payload).expect(201);
    const sale = (await postCheckout()).body.data;
    const refund = (await client.post(pos + '/orders/' + sale.id + '/refund').auth(token, { type: 'bearer' }).send({}).expect(200)).body.data;
    expect((await postCheckout()).body.data).toEqual(sale);
    const lookup = await client.get(pos + '/checkout-commands/' + f.payload.commandId).auth(token, { type: 'bearer' }).expect(200);
    expect(lookup.body.data.result).toEqual(sale);

    const orderFields = [
      'id', 'tenantId', 'customerId', 'status', 'totalAmount', 'paymentStatus', 'shippingAddress', 'orderNumber',
      'businessDate', 'orderType', 'paymentMethod', 'shiftId', 'discountAmount', 'discountNote', 'salesStaffId',
      'createdAt', 'updatedAt', 'items',
    ];
    const itemFields = ['id', 'orderId', 'productId', 'quantity', 'unitPrice', 'discountRate', 'finalUnitPrice'].sort();
    expect({
      sale: Object.keys(sale).sort(), refund: Object.keys(refund).sort(),
      saleItem: Object.keys(sale.items[0]).sort(), refundItem: Object.keys(refund.items[0]).sort(),
      payment: Object.keys(sale.payments[0]).sort(),
    }).toEqual({
      sale: [...orderFields, 'payments'].sort(), refund: orderFields.sort(),
      saleItem: itemFields, refundItem: itemFields, payment: ['id', 'orderId', 'tenantId', 'method', 'amount'].sort(),
    });
  });

  it('returns HTTP 409 for a changed committed payload with no additional writes', async () => {
    const f = await fixture(2);
    const token = signAccessToken({ userId: f.staff.id, email: f.staff.email, tenantId: f.tenantId, plan: 'pro', permissions: ['manage:pos'] });
    const sale = await request(app).post('/api/v1/admin/pos/checkout').set('Authorization', `Bearer ${token}`).send(f.payload);
    expect(sale.status).toBe(201);
    const changed = await request(app).post('/api/v1/admin/pos/checkout').set('Authorization', `Bearer ${token}`).send({ ...f.payload, orderDiscountAmount: 5 });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('COMMAND_PAYLOAD_CONFLICT');
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
    expect(await basePrisma.checkoutCommand.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.orderPayment.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } })).toBe(1);
  });

  it('normalizes defaults consistently between direct calls and HTTP without merging/reordering lines', async () => {
    const f = await fixture(3);
    const item = { productId: f.product.id, quantity: 1 };
    const rest = { commandId: f.payload.commandId, shiftId: f.payload.shiftId, paymentMethod: f.payload.paymentMethod, payments: f.payload.payments };
    const original = await inTenant(f, () => CheckoutService.checkout(f.payload));
    const token = signAccessToken({ userId: f.staff.id, email: f.staff.email, tenantId: f.tenantId, permissions: ['manage:pos'] });
    const replay = await request(app).post('/api/v1/admin/pos/checkout').set('Authorization', `Bearer ${token}`).send({ ...rest, cartItems: [item], orderDiscountNote: '', commandId: f.payload.commandId.toUpperCase(), adminPin: 'exclude-from-hash' });
    expect(replay.status).toBe(201);
    expect(replay.body.data).toEqual(original);
    const secondCommand = randomUUID();
    const different = await inTenant(f, () => CheckoutService.checkout({ ...f.payload, commandId: secondCommand, payments: [], cartItems: [f.payload.cartItems[0], { ...f.payload.cartItems[0], discountRate: 10 }] }));
    await expect(inTenant(f, () => CheckoutService.checkout({ ...f.payload, commandId: secondCommand, payments: [], cartItems: [{ ...f.payload.cartItems[0], discountRate: 10 }, f.payload.cartItems[0]] }))).rejects.toMatchObject({ statusCode: 409 });
    expect(different.items).toHaveLength(2);
    expect(different.payments).toHaveLength(1);
  });

  it('isolates lookup and replay by tenant, using only the existing POS permission', async () => {
    const first = await fixture(); const other = await fixture();
    other.payload.commandId = first.payload.commandId;
    const result = await inTenant(first, () => CheckoutService.checkout(first.payload));
    expect(await inTenant(other, () => CheckoutCommandService.getResult(first.payload.commandId))).toMatchObject({ status: 'UNKNOWN' });
    const otherResult = await inTenant(other, () => CheckoutService.checkout(other.payload));
    expect(otherResult.id).not.toBe(result.id);
    const token = signAccessToken({ userId: other.staff.id, email: other.staff.email, tenantId: other.tenantId, permissions: ['manage:pos'] });
    const found = await request(app).get(`/api/v1/admin/pos/checkout-commands/${first.payload.commandId}`).set('Authorization', `Bearer ${token}`);
    expect(found.status).toBe(200); expect(found.body.data.result.id).toBe(otherResult.id);
    expect((await request(app).get(`/api/v1/admin/pos/checkout-commands/${first.payload.commandId}`).set("x-tenant-id", first.tenantId)).status).toBe(401);
    const denied = signAccessToken({ userId: other.staff.id, email: other.staff.email, tenantId: other.tenantId, permissions: ['read:products'] });
    expect((await request(app).get(`/api/v1/admin/pos/checkout-commands/${first.payload.commandId}`).set('Authorization', `Bearer ${denied}`)).status).toBe(403);
  });

  it('chooses one committed payload winner for concurrent different payloads on the same key', async () => {
    const f = await fixture(2);
    fault.barrier = true; fault.arrivals = 0; fault.gate = new Promise<void>((resolve) => { fault.release = resolve; });
    const results = await Promise.allSettled([f.payload, { ...f.payload, paymentMethod: 'CARD' as const }].map((payload) => inTenant(f, () => CheckoutService.checkout(payload))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.flatMap((r) => r.status === 'rejected' ? [r.reason.statusCode] : [])).toEqual([409]);
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
  });

  it('allows only one distinct command to buy the last unit', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.payload, { ...f.payload, commandId: randomUUID() }].map((payload) => inTenant(f, () => CheckoutService.checkout(payload))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.flatMap((r) => r.status === 'rejected' ? [r.reason.statusCode] : [])).toEqual([400]);
    expect(await basePrisma.checkoutCommand.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect((await basePrisma.productBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).quantity).toBe(0);
  });

  it('reports an uncommitted claim as UNKNOWN without mistaking it for failure or confirmation', async () => {
    const f = await fixture(); fault.holdClaim = true;
    fault.gate = new Promise<void>((resolve) => { fault.release = resolve; });
    fault.claimReady = new Promise<void>((resolve) => { fault.claimed = resolve; });
    const sale = inTenant(f, () => CheckoutService.checkout(f.payload));
    await fault.claimReady;
    expect(await inTenant(f, () => CheckoutCommandService.getResult(f.payload.commandId))).toEqual({ commandId: f.payload.commandId, status: 'UNKNOWN' });
    fault.release(); await sale;
    expect(await inTenant(f, () => CheckoutCommandService.getResult(f.payload.commandId))).toMatchObject({ status: 'SUCCEEDED' });
  });

  it.each(['CheckoutCommand.createMany', 'Product.updateMany', 'ProductBatch.updateMany', 'Order.create', 'Order.findFirst', 'InventoryTransaction.create', 'SaleBatchAllocation.createMany', 'CheckoutCommand.updateMany'])('rolls back all writes after an injected %s failure, then reuses the original command', async (stage) => {
    const f = await fixture(); fault.stage = stage;
    await expect(inTenant(f, () => CheckoutService.checkout(f.payload))).rejects.toThrow('Injected failure');
    fault.stage = '';
    await noSale(f, 1);
    expect(await inTenant(f, () => CheckoutCommandService.getResult(f.payload.commandId))).toMatchObject({ status: 'UNKNOWN' });
    await inTenant(f, () => CheckoutService.checkout(f.payload));
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
  });

  it('rolls back stock, order/items and command when PostgreSQL rejects a payment record', async () => {
    const f = await fixture();
    await basePrisma.$executeRawUnsafe(`CREATE FUNCTION synthetic_payment_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${f.tenantId}' THEN RAISE EXCEPTION 'Injected payment failure'; END IF; RETURN NEW; END $$`);
    await basePrisma.$executeRawUnsafe('CREATE TRIGGER synthetic_payment_failure BEFORE INSERT ON order_payments FOR EACH ROW EXECUTE FUNCTION synthetic_payment_failure()');
    try {
      await expect(inTenant(f, () => CheckoutService.checkout(f.payload))).rejects.toThrow('Injected payment failure');
      await noSale(f, 1);
    } finally {
      await basePrisma.$executeRawUnsafe('DROP TRIGGER synthetic_payment_failure ON order_payments');
      await basePrisma.$executeRawUnsafe('DROP FUNCTION synthetic_payment_failure()');
    }
  });

  it('rolls back after a real process crash before commit and recovers in a new process', async () => {
    const f = await fixture();
    const crash = await commandProcess(f, 'crash-before-commit');
    expect(crash.crashCheckpoint).toBe(true);
    expect(crash.code).toBeNull();
    expect(crash.signal).toBe('SIGKILL');
    expect(crash.result).toBeUndefined();
    await noSale(f, 1);
    expect(await inTenant(f, () => CheckoutCommandService.getResult(f.payload.commandId))).toMatchObject({ status: 'UNKNOWN' });
    const replay = await commandProcess(f, 'reply');
    expect(replay.code).toBe(0); expect(replay.result).toHaveProperty('id');
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
  });

  it('recovers a committed lost response after the command service process exits and restarts', async () => {
    const f = await fixture();
    const lost = await commandProcess(f, 'drop-after-commit');
    expect(lost.code).toBe(0); expect(lost.result).toBeUndefined();
    const stored = await inTenant(f, () => CheckoutCommandService.getResult(f.payload.commandId));
    const replay = await commandProcess(f, 'reply');
    expect(stored.status).toBe('SUCCEEDED');
    if (stored.status === 'SUCCEEDED') expect(replay.result).toEqual(stored.result);
    expect(await basePrisma.order.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.orderPayment.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await basePrisma.saleBatchAllocation.count({ where: { tenantId: f.tenantId } })).toBe(1);
  });

  it('withholds inconsistent restored receipts without editing a sale or retrying the effect', async () => {
    const f = await fixture(2);
    const token = signAccessToken({ userId: f.staff.id, email: f.staff.email, tenantId: f.tenantId, plan: 'pro', permissions: ['manage:pos'] });
    const pos = '/api/v1/admin/pos';
    const client = request(app);
    const send = (body: unknown) => client.post(pos + '/checkout').auth(token, { type: 'bearer' }).send(body as object);
    const read = (id: string) => client.get(pos + '/checkout-commands/' + id).auth(token, { type: 'bearer' });
    const { payments: _implicit, ...original } = f.payload;
    const sale = (await send(original).expect(201)).body.data;
    const command = await basePrisma.checkoutCommand.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    const payment = sale.payments[0];
    const item = sale.items[0];
    const forged = [
      { payments: [{ ...payment, amount: '1' }] },
      { payments: [{ ...payment, amount: '1' }], totalAmount: '1' },
      { payments: [{ ...payment, id: randomUUID() }] },
      { payments: [{ ...payment, method: 'CARD' }] },
      { items: [{ ...item, id: randomUUID() }] },
      { items: [{ ...item, unitPrice: '99', finalUnitPrice: '99' }] },
      { discountAmount: '1' }, { businessDate: null },
    ];
    // Add synthetic restored commands in the private test database. No
    // checkout, payment, movement or existing receipt is updated or deleted.
    for (const patch of forged) {
      const commandId = randomUUID();
      const result = { ...sale, ...patch };
      const posted = await basePrisma.checkoutCommand.create({ data: {
        tenantId: f.tenantId, storeId: f.tenantId, commandId, kind: command.kind,
        payloadHash: command.payloadHash, status: 'SUCCEEDED', orderId: sale.id, completedAt: new Date(), result,
      } });
      for (const response of [await read(commandId).expect(503), await send({ ...original, commandId }).expect(503)]) {
        expect(response.body).toMatchObject({ success: false, error: { code: 'COMMAND_UNKNOWN' } });
        expect(response.body).not.toHaveProperty('data');
        expect(JSON.stringify(response.body)).not.toContain(payment.id);
      }
      expect((await basePrisma.checkoutCommand.findUniqueOrThrow({ where: { id: posted.id } })).result).toEqual(result);
    }
    const where = { tenantId: f.tenantId };
    expect(await basePrisma.order.count({ where })).toBe(1);
    expect(await basePrisma.orderPayment.count({ where })).toBe(1);
    expect(await basePrisma.inventoryTransaction.count({ where })).toBe(1);
    expect(await basePrisma.saleBatchAllocation.count({ where })).toBe(1);
    expect((await basePrisma.product.findUniqueOrThrow({ where: { id: f.product.id } })).stockQuantity).toBe(1);
    expect((await read(original.commandId).expect(200)).body.data.result).toEqual(sale);
    expect((await send(original).expect(201)).body.data).toEqual(sale);
  });

  it('enforces tenant/order/result identity constraints in PostgreSQL', async () => {
    const f = await fixture(); const other = await fixture();
    await inTenant(f, () => CheckoutService.checkout(f.payload));
    const saved = await basePrisma.checkoutCommand.findFirstOrThrow({ where: { tenantId: f.tenantId } });
    await expect(basePrisma.checkoutCommand.update({ where: { id: saved.id }, data: { tenantId: other.tenantId } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(basePrisma.checkoutCommand.update({ where: { id: saved.id }, data: { result: { id: randomUUID() } } })).rejects.toThrow('checkout_commands_result_state_check');
  });
});
