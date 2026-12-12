// Synthetic-only. The app receives a scoped runtime URL and genuine employee
// login. Fixture ownership and negative-test mutations stay in this process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exerciseReservedSale } from '../../pos-ui/e2e/reserved-pos/scenario';
import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import app from '../src/app';
import { basePrisma } from '../src/lib/prisma';
import { hashPassword } from '../src/lib/password';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { proposalDefaults } from '../src/modules/store-policy/rules';

const endpoint = new URL(process.env.DATABASE_URL!);
assert.equal(endpoint.username, 'till_runtime');
assert.equal(endpoint.hostname, 'localhost');
assert.equal(endpoint.pathname, '/reserved_pos_synthetic');
assert.match(endpoint.searchParams.get('host') ?? '', /^\/private\/tmp\/phrc-[a-zA-Z0-9]+\/till$/);
endpoint.username = 'fixture_owner';
assert.equal(endpoint.href, process.env.MATRIX_OWNER_URL);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.PHARMACY_FINANCE_PROFILE, undefined);
assert.equal(process.env.TILL_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const evidence = process.env.TILL_EVIDENCE!;
const owner = new PrismaClient({ datasourceUrl: endpoint.href });
const dist = resolve('../pos-ui/dist');
assert(existsSync(join(dist, 'index.html')));
const web = express();
web.use((req, res, next) => req.path.startsWith('/api/') ? app(req, res) : next());
web.use(express.static(dist, { index: false }));
web.get(['/', '/login'], rateLimit({ windowMs: 60_000, limit: 40 }),
  (_req, res) => res.sendFile('index.html', { root: dist }));
const server = web.listen(0, '127.0.0.1');
const prefix = '/api/v1/admin';
const ops = '/inventory/operations';
const phone = 'SYNTHETIC-1172';
const unitPrice = '25.0001';
const employeeCode = 'SYNTHETIC-' + randomUUID();
const reason = 'Synthetic counter pickup';

async function seed() {
  const [runtime] = await basePrisma.$queryRaw<{ local: boolean; role: string; restricted: boolean }[]>`
    SELECT current_user::text AS role, inet_client_addr() IS NULL AND current_setting('listen_addresses')='' AS local,
      NOT rolsuper AND NOT rolbypassrls AS restricted FROM pg_roles WHERE rolname=current_user`;
  assert.deepEqual(runtime, { local: true, role: 'till_runtime', restricted: true });
  const password = randomUUID(), email = 'counter@example.invalid';
  const tenant = await owner.tenant.create({ data: { slug: 'default', name: 'Synthetic', plan: 'pro' } });
  const tenantId = tenant.id, storeId = tenant.id;
  const user = await owner.user.create({ data: { tenantId, email, fullName: '合成收銀員', employeeCode,
    passwordHash: await hashPassword(password) } });
  await grantFixtureRole(owner, tenantId, user.id, ['manage:pos', 'read:orders', 'update:orders', 'create:orders',
    'read:products', 'create:products', 'update:products', 'release:product_batches', 'read:shifts', 'manage:shifts']);
  const grant = await owner.rolePermission.findFirstOrThrow({ where: { role: { userRoles: { some: { userId: user.id } } },
    permission: { action: 'update', resource: 'orders' } } });
  const login = await request(server).post(prefix + '/auth/login').send({ email, password }).expect(200);
  async function post(path: string, body: object) {
    const response = await request(server).post(prefix + path)
      .set('Authorization', 'Bearer ' + login.body.data.accessToken).send(body);
    assert.equal(response.status, 200, path + ' ' + response.body.error?.code);
    return response.body.data;
  }
  const customer = await owner.customer.create({ data: { tenantId, phone, name: '合成會員' } });
  const shift = await owner.shift.create({ data: { tenantId, staffId: user.id, openedAt: new Date() } });
  const bin = await owner.stockLocation.create({ data: { tenantId, storeId, name: '合成櫃位', code: 'COUNTER-01' } });
  const proposalId = randomUUID(), policy = '/organization/operating-policy';
  await owner.$executeRaw`INSERT INTO store_policy_officers(tenant_id,store_id,actor_id,office,source)
    VALUES(${tenantId},${storeId},${user.id},'OWNER','isolated till fixture')`;
  await post(policy, { id: proposalId, kind: 'PROPOSE', expectedRevision: 0, reason, rules: proposalDefaults });
  await post(policy, { id: randomUUID(), kind: 'ACTIVATE', proposalId, expectedRevision: 1, reason });
  const create = (path: string, data: object) => post(ops + '/' + path, { commandId: randomUUID(), ...data });
  async function receive(sku: string, name: string, retailPrice: string, quantity: number, batchNumber: string) {
    const product = await owner.product.create({ data: { tenantId, sku, name, retailPrice, costPrice: '3', stockUnitLabel: '片' } });
    const productId = product.id;
    const line = await create('purchase-lines', { productId, stockLocationId: bin.id, orderedQuantity: quantity });
    const approval = await create('receipt-approvals', { purchaseLineId: line.id, lineRevision: 1, batchNumber,
      expiryDate: '2099-08-31T00:00:00.000Z', unitCost: '3', delivered: quantity, released: quantity,
      quarantined: 0, pending: 0, rejected: 0, sourceRevision: randomUUID() });
    await create('deliveries', { approvalId: approval.id });
    return owner.productBatch.findFirstOrThrow({ where: { productId, storeId, tenantId, batchNumber } });
  }
  const lot = await receive('HOLD-7', '合成保留商品・原批交付與數量核對示例', unitPrice, 7, 'LOT-07');
  const ordinary = await receive('CART-1', '合成一般商品', '5', 2, 'LOT-02');
  const reservationId = randomUUID();
  const expiresIn = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  await create('reservations', { action: 'RESERVE', reservationId, customerId: customer.id, productId: lot.productId,
    batchId: lot.id, quantity: 7, stockLocationId: bin.id, expiresAt: expiresIn(15), reason });
  const renew = () => create('reservations', { action: 'RENEW', reservationId, expectedRevision: 1, expiresAt: expiresIn(30), reason });
  const revoke = () => owner.rolePermission.delete({ where: { roleId_permissionId: grant } });
  const restore = () => owner.rolePermission.create({ data: grant });
  const price = (retailPrice: string) => owner.product.update({ where: { id: lot.productId }, data: { retailPrice } });

  async function reconcile(remaining: number, quantities: number[], regular = 0) {
    const balance = await owner.stockBalance.findFirstOrThrow({ where: { tenantId, storeId, productId: lot.productId,
      batchId: lot.id, stockLocationId: bin.id, disposition: 'RELEASED' } });
    assert.deepEqual([balance.quantity, balance.reserved], [remaining, remaining]);
    const events = await owner.stockReservationEvent.findMany({ where: { reservationId, action: 'FULFILL' }, orderBy: { revision: 'asc' } });
    assert.deepEqual(events.map(e => e.units), quantities);
    assert.equal(await owner.order.count(), quantities.length + regular);
    assert.equal(await owner.orderPayment.count(), quantities.length + regular);
    assert.equal(await owner.inventoryTransaction.count({ where: { type: 'OUT' } }), quantities.length + regular);
    assert.equal(await owner.stockReservationEvent.count({ where: { action: 'ACK' } }), 0);
    for (const [index, event] of events.entries()) {
      const order = await owner.order.findFirstOrThrow({ where: { id: event.orderId!, tenantId, customerId: customer.id,
        shiftId: shift.id, paymentStatus: 'paid' }, include: { payments: true } });
      const amount = ['100.0004', '75.0003'][index];
      assert.deepEqual(order.payments.map(p => [p.method, p.amount.toString()]), [[index ? 'CARD' : 'CASH', amount]]);
      assert.equal(order.totalAmount.toString(), amount);
      assert.equal(await owner.checkoutCommand.count({ where: { tenantId, storeId, actorId: user.id, commandId: event.commandId,
        payloadVersion: 3, status: 'SUCCEEDED' } }), 1);
      assert.equal(await owner.saleBatchAllocation.count({ where: { orderId: order.id, batchId: lot.id, quantity: event.units } }), 1);
    }
    console.log('TILL_FACTS', JSON.stringify({ remaining, reserved: balance.reserved, quantities,
      ordinary: regular, payments: events.length + regular, automaticAcknowledgements: 0 }));
  }
  const closed = (value: boolean) => owner.shift.update({ where: { id: shift.id },
    data: { status: value ? 'CLOSED' : 'OPEN', closedAt: value ? new Date() : null } });
  return { user, tenantId, customer, shift, lot, ordinary, reservationId, renew, revoke, restore, price, closed, reconcile,
    employeeCode, phone, unitPrice };
}

async function exercise() {
  if (!server.listening) await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object' && address.address === '127.0.0.1');
  const origin = 'http://127.0.0.1:' + address.port;
  const state = await seed();
  await exerciseReservedSale(origin, evidence, state);
}

exercise().then(() => console.log('TILL_COMPLETED')).catch(error => {
  console.error(error); process.exitCode = 1;
}).finally(async () => {
  server.close(); await Promise.all([owner.$disconnect(), basePrisma.$disconnect()]);
});
