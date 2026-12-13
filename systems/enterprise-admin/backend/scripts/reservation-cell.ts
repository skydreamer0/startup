import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaClient, type Prisma } from '@prisma/client';
import request from 'supertest';
import app, { createApp } from '../src/app';
import { withScopedTransaction } from '../src/platform/access/scoped-db';
import { hashPassword } from '../src/lib/password';
import { proposalDefaults } from '../src/modules/store-policy/rules';
import { taipeiBusinessDay } from '../src/lib/business-day';
import { basePrisma } from '../src/lib/prisma';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { expireDueReservations } from '../src/modules/inventory/expire-reservations';
import { signAccessToken } from '../src/lib/jwt';

const runtime = new URL(process.env.DATABASE_URL!);
assert.equal(runtime.username, 'reservation_runtime');
assert.equal(runtime.hostname, 'localhost');
assert.equal(runtime.pathname, '/ar11_reservation');
assert.match(runtime.searchParams.get('host') ?? '', /^\/private\/tmp\/phrc-[a-zA-Z0-9]+\/reserve$/);
runtime.username = 'fixture_owner';
assert.equal(runtime.href, process.env.MATRIX_OWNER_URL);
const owner = new PrismaClient({ datasourceUrl: runtime.href });
const server = app.listen(0, '127.0.0.1');
const prefix = '/api/v1/admin';
const operations = '/inventory/operations';
const reservations = operations + '/reservations';
const checkout = '/pos/reserved-checkouts';
const permissions = ['read:products', 'create:products', 'update:products', 'release:product_batches',
  'create:orders', 'read:orders', 'update:orders', 'manage:pos', 'read:shifts', 'manage:shifts'];
const reason = 'Synthetic customer pickup';
const future = (minutes = 10) => new Date(Date.now() + minutes * 60_000).toISOString();
const run = async () => {
  const [runtimeInfo] = await basePrisma.$queryRaw<{ role: string; local: boolean }[]>`
    SELECT current_user::text AS role, inet_client_addr() IS NULL AND current_setting('listen_addresses')='' AS local`;
  assert.deepEqual(runtimeInfo, { role: 'reservation_runtime', local: true });
  const restart = process.argv[2] === 'restart';
  const preflight = process.argv[2] === 'preflight';
  const email = preflight ? 'unactivated@example.invalid' : 'ar11@example.invalid';
  assert.equal(process.env.PHARMACY_FINANCE_PROFILE, undefined);
  const password = randomUUID();
  async function account(slug: string, address: string) {
    const tenant = await owner.tenant.create({ data: { slug, name: slug, plan: 'pro' } });
    const actor = await owner.user.create({ data: { email: address, fullName: 'Synthetic', tenantId: tenant.id, passwordHash: slug === 'default' ? await hashPassword(password) : 'fixture' } });
    await grantFixtureRole(owner, tenant.id, actor.id, permissions);
    return actor;
  }
  const user = restart ? await owner.user.findUniqueOrThrow({ where: { email } }) : await account(preflight ? 'unactivated' : 'default', email);
  const tenantId = user.tenantId, storeId = tenantId;
  const token = (actor = user, grants = permissions) => 'Bearer ' + signAccessToken({ userId: actor.id, email: actor.email,
    tenantId: actor.tenantId, permissions: grants });
  const auth = restart || preflight ? token() : 'Bearer ' +
    (await request(server).post(prefix + '/auth/login').send({ email, password }).expect(200)).body.data.accessToken;
  const post = (path: string, data: object, bearer = auth) => request(server).post(prefix + path).set('Authorization', bearer).send(data);
  const get = (path: string, bearer = auth) => request(server).get(prefix + path).set('Authorization', bearer);
  async function ok(path: string, data: object, expected = 200) {
    const res = await post(path, data);
    assert.equal(res.status, expected, JSON.stringify([path, res.status, res.body.error]));
    return res.body.data;
  }
  const customer = restart ? await owner.customer.findFirstOrThrow({ where: { tenantId, phone: 'AR11' } })
    : await owner.customer.create({ data: { tenantId, phone: 'AR11', name: 'Synthetic' } });
  const customerId = customer.id;
  const shift = restart ? await owner.shift.findFirstOrThrow({ where: { tenantId, staffId: user.id, status: 'CLOSED' } })
    : await owner.shift.create({ data: { tenantId, staffId: user.id, openedAt: new Date() } });
  const sale = (productId: string, quantity: number) => ({ commandId: randomUUID(), shiftId: shift.id, customerId,
    cartItems: [{ productId, quantity }], paymentMethod: 'CASH' });
  const fulfill = (productId: string, reservationId: string, expectedRevision: number, quantity: number) =>
    ({ ...sale(productId, quantity), payloadVersion: 3, reservationId, expectedRevision, expectedAmount: String(25 * quantity) });
  if (restart) {
    const first = await owner.stockReservationEvent.findFirstOrThrow({ where: { tenantId, action: 'FULFILL', units: 4 } });
    const header = await owner.stockReservation.findFirstOrThrow({ where: { tenantId, id: first.reservationId } });
    const input = { ...fulfill(header.productId, header.id, first.revision - 1, 4), commandId: first.commandId };
    const before = await owner.order.count();
    const restored = await ok(checkout, input, 201);
    assert.equal(restored.id, first.orderId);
    assert.equal(restored.reservation.remaining, 3);
    assert.equal((await get(checkout + '/' + input.commandId).expect(200)).body.data.result.id, first.orderId);
    assert.equal(await owner.order.count(), before);
    console.log('RESERVATION_PASS restart');
    return;
  }
  const bin = (code: string) => owner.stockLocation.create({ data: { tenantId, storeId, name: code, code } });
  const a = await bin('A'), b = await bin('B');
  const product = (sku: string) => owner.product.create({ data: { tenantId, sku, name: sku, retailPrice: 25, costPrice: 10 } });
  const operate = (kind: string, data: object) => ok(operations + '/' + kind, { commandId: randomUUID(), ...data });
  async function receive(productId: string, lot: string, binId: string, qty: number, year = 2099, quarantine = 0) {
    const line = await operate('purchase-lines', { productId, stockLocationId: binId, orderedQuantity: qty + quarantine });
    const approval = await operate('receipt-approvals', { purchaseLineId: line.id, lineRevision: 1, batchNumber: lot,
      expiryDate: year + '-01-01T00:00:00.000Z', unitCost: binId === b.id ? '12.0001' : '10.0001', delivered: qty + quarantine, released: qty,
      quarantined: quarantine, pending: 0, rejected: 0, sourceRevision: 'SYNTHETIC-' + randomUUID() });
    await operate('deliveries', { approvalId: approval.id });
    return owner.productBatch.findFirstOrThrow({ where: { productId, storeId, tenantId, batchNumber: lot } });
  }
  const reserve = (productId: string, batchId: string, quantity: number, stockLocationId = a.id) =>
    ({ action: 'RESERVE', commandId: randomUUID(), reservationId: randomUUID(), customerId, productId, batchId,
      stockLocationId, quantity, expiresAt: future(), reason });
  const mutate = (reservationId: string, expectedRevision: number, action: string) =>
    ({ commandId: randomUUID(), reservationId, expectedRevision, action, reason });
  async function waitForContender(tx: Prisma.TransactionClient, claim = false) {
    for (let i = 0; i < 120; i++) {
      const [wait] = await tx.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS(SELECT FROM pg_stat_activity a WHERE datname=current_database()
          AND pg_backend_pid()=ANY(pg_blocking_pids(a.pid))
          AND (NOT ${claim} OR EXISTS (SELECT FROM pg_locks l WHERE l.pid=a.pid
            AND l.relation='checkout_commands'::regclass AND NOT l.granted AND l.mode='RowExclusiveLock'))) AS waiting`;
      if (wait.waiting) return;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.fail('reservation request must actually wait on the ' + (claim ? 'command' : 'product'));
  }
  const item = await product('AR11-PARTIAL');
  const lot = await receive(item.id, 'FIXED', a.id, 7, 2099, 2);
  const hold = reserve(item.id, lot.id, 7);
  if (preflight) {
    const denied = await post(reservations, hold).expect(409);
    assert.equal(denied.body.error.code, 'RESERVATION_WRITER_NOT_ACTIVE');
    assert.equal(await owner.stockReservation.count(), 0);
    assert.equal(await owner.stockBalance.count({ where: { reserved: { gt: 0 } } }), 0);
    console.log('RESERVATION_PASS preflight');
    return;
  }
  const balance = (batchId: string, stockLocationId = a.id) => owner.stockBalance.findFirstOrThrow({
    where: { tenantId, storeId, batchId, stockLocationId, disposition: 'RELEASED' } });
  await post(reservations, hold, token(user, ['read:products', 'read:orders'])).expect(403);
  await post(reservations, { ...hold, quantity: 8 }).expect(409);
  await post(reservations, { ...hold, stockLocationId: b.id }).expect(409);
  await post(reservations, { ...hold, expiresAt: future(-1) }).expect(409);
  await post(reservations, { ...hold, quantity: 0.5 }).expect(400);
  const [one, two] = await Promise.all([ok(reservations, hold), ok(reservations, hold)]);
  assert.deepEqual(one, two);
  await post(reservations, { ...hold, quantity: 5 }).expect(409);
  await post(reservations, { ...hold, commandId: randomUUID() }).expect(409);
  assert.equal((await balance(lot.id)).reserved, 7);
  await assert.rejects(owner.stockBalance.update({ where: { id: (await balance(lot.id)).id },
    data: { reserved: 0 } }), /below committed reservations/);
  assert.equal((await balance(lot.id)).reserved, 7);
  const queue = await get(reservations + '?productId=' + item.id).expect(200);
  assert.equal(queue.headers['cache-control'], 'private, no-store');
  assert.deepEqual(queue.body.data.policy, { canCreate: true, canUpdate: true, canFulfill: false });
  assert.deepEqual((await get(reservations, token(user, ['read:products', 'read:orders'])).expect(200)).body.data.policy,
    { canCreate: false, canUpdate: false, canFulfill: false });
  assert.deepEqual(queue.body.data.scope, { tenantId, storeId, actorId: user.id });
  const receiptUrl = operations + '/reservation-commands/' + hold.commandId + '?action=RESERVE';
  const stored = await get(receiptUrl).expect(200);
  assert.equal(stored.headers['cache-control'], 'private, no-store');
  assert.equal(stored.body.data.status, 'SUCCEEDED');
  assert.match(stored.body.data.payloadHash, /^[0-9a-f]{64}$/);
  assert.equal(stored.body.data.result.reservationId, hold.reservationId);
  assert.equal((await get(receiptUrl.replace('RESERVE', 'CANCEL')).expect(200)).body.data.status, 'UNKNOWN');
  await get(receiptUrl, token(user, ['read:products', 'read:orders', 'update:orders'])).expect(403);
  assert.deepEqual(queue.body.data.items.map((r: { reservationId: string; remaining: number; due: boolean }) =>
    [r.reservationId, r.remaining, r.due]), [[hold.reservationId, 7, false]]);
  assert.deepEqual((await get(reservations + '?state=due').expect(200)).body.data.items, []);
  assert.deepEqual((await get(reservations + '?after=' + hold.reservationId).expect(200)).body.data.items, []);
  await get(reservations + '?storeId=' + randomUUID()).expect(400);
  const sku = (await get('/pos/products/lookup?code=' + item.sku).expect(200)).body.data[0];
  assert.deepEqual([sku.stockQuantity, sku.eligibleReleasedQuantity], [9, 0]);
  const overview = (await get(operations + '/overview?q=' + item.sku).expect(200)).body.data.items[0];
  assert.deepEqual([overview.bookQuantity, overview.reservedQuantity, overview.sellableQuantity], [9, 7, 0]);
  await post('/pos/checkout', sale(item.id, 1)).expect(400);
  const direct = sale(item.id, 1);
  await post('/pos/checkout', { ...direct, cartItems: [...direct.cartItems, ...direct.cartItems] }).expect(400);
  await post('/pos/package-checkouts', { ...sale(item.id, 2), payloadVersion: 2,
    cartItems: [{ productId: item.id, quantity: 2, packageRevisionId: randomUUID(), packageCount: 1 }] }).expect(400);
  assert.equal((await balance(lot.id)).reserved, 7);
  await post('/orders', { customerId, items: [{ productId: item.id, quantity: 1 }] }).expect(400);
  assert.equal(await owner.order.count(), 0);
  assert.equal(await owner.inventoryTransaction.count({ where: { type: 'OUT' } }), 0);
  console.log('RESERVATION_GUARD held=7 physical=9 quarantine=2 net=0 POS+duplicate lines+package+orders blocked');
  const policyPath = '/organization/operating-policy';
  const proposalId = randomUUID();
  const probe = fulfill(item.id, hold.reservationId, 1, 1);
  const inactive = await post(checkout, probe).expect(409);
  assert.equal(inactive.body.error.code, 'RESERVED_SALE_POLICY_REQUIRED');
  await owner.$executeRaw`INSERT INTO store_policy_officers(tenant_id,store_id,actor_id,office,source)
    VALUES(${tenantId},${storeId},${user.id},'OWNER','isolated reservation fixture')`;
  await ok(policyPath, { id: proposalId, kind: 'PROPOSE', expectedRevision: 0, reason, rules: proposalDefaults });
  await post(checkout, probe).expect(409);
  await ok(policyPath, { id: randomUUID(), kind: 'ACTIVATE', proposalId, expectedRevision: 1, reason });
  const peer = await owner.user.create({ data: { tenantId, email: 'other-ar11@example.invalid',
    fullName: 'Other till', passwordHash: 'fixture' } });
  await grantFixtureRole(owner, tenantId, peer.id, permissions);
  assert.equal((await get(receiptUrl, token(peer)).expect(200)).body.data.status, 'UNKNOWN');
  await post(checkout, probe, token(peer)).expect(409);
  assert.equal((await balance(lot.id)).reserved, 7);
  const earlier = await receive(item.id, 'FIRST', a.id, 3, 2098);
  await receive(item.id, 'FIXED', b.id, 2);
  const delivery = fulfill(item.id, hold.reservationId, 1, 4);
  const rejected = await post(checkout, { ...delivery, expectedAmount: '99.9999' }).expect(409);
  assert.equal(rejected.body.error.command.code, 'CONFLICT');
  await post(checkout, { ...delivery, expectedAmount: '100.00001' }).expect(400);
  await post('/pos/checkout', delivery).expect(400);
  const wrongCustomer = await owner.customer.create({ data: { tenantId, name: 'Other', phone: 'AR11-OTHER' } });
  await post(checkout, { ...delivery, customerId: wrongCustomer.id }).expect(409);
  assert.equal((await balance(lot.id)).reserved, 7);
  assert.equal(await owner.order.count(), 0);
  const [order, duplicate] = await Promise.all([ok(checkout, delivery, 201), ok(checkout, { ...delivery, expectedAmount: '100.0000' }, 201)]);
  assert.deepEqual(order, duplicate);
  assert.equal(order.reservation.commandId, delivery.commandId);
  assert.equal((await get(reservations).expect(200)).body.data.policy.canFulfill, true);
  assert.deepEqual([order.reservation.remaining, order.reservation.delivered], [3, 4]);
  await post(checkout, { ...delivery, expectedRevision: 2 }).expect(409);
  await post(checkout, { ...delivery, expectedAmount: '100.0001' }).expect(409);
  const scopedRead = checkout + '/' + delivery.commandId;
  assert.equal((await get(scopedRead, token(peer)).expect(200)).body.data.status, 'UNKNOWN');
  const held = createApp({ mode: 'RECOVERY_HOLD', generation: 'a'.repeat(64), grantsExpireAt: Date.now() + 60_000,
    grants: [{ tenantId, storeId, actorId: user.id, kinds: ['POS_CHECKOUT'] }] }).listen(0, '127.0.0.1');
  try {
    const denied = await request(held).post(prefix + checkout).set('Authorization', auth).send(delivery).expect(503);
    assert.equal(denied.body.error.command.retryability, 'QUERY_SAME_COMMAND');
    await request(held).get(prefix + scopedRead).set('Authorization', token(peer)).expect(403);
    const recovered = await request(held).get(prefix + scopedRead).set('Authorization', auth).expect(200);
    assert.deepEqual(recovered.body.data.result, order);
  } finally { held.close(); }
  console.log('RESERVATION_RECOVERY held writes stopped, scoped same-command read only, foreign actor denied');
  await post(checkout, { ...delivery, commandId: randomUUID() }).expect(409);
  await post(checkout, { ...delivery, expectedRevision: 2 }, token(user, ['manage:pos'])).expect(403);
  assert.equal((await balance(earlier.id)).quantity, 3);
  assert.equal((await balance(lot.id, b.id)).quantity, 2);
  const finish = await ok(checkout, fulfill(item.id, hold.reservationId, 2, 3), 201);
  assert.deepEqual([finish.reservation.remaining, finish.reservation.delivered], [0, 7]);
  const ack = { ...mutate(hold.reservationId, 3, 'ACK'), orderId: finish.id };
  await ok(reservations, ack); await ok(reservations, ack);
  await post(reservations, { ...ack, commandId: randomUUID(), expectedRevision: 4 }).expect(409);
  const items = await owner.stockEntry.findMany({ where: { productId: item.id, delta: { lt: 0 } } });
  assert.equal(items.length, 2);
  assert(items.every(x => x.stockLocationId === a.id && x.batchId === lot.id));
  assert.deepEqual(items.map(x => x.delta).sort(), [-3, -4]);
  assert.equal((await owner.orderPayment.aggregate({ _sum: { amount: true } }))._sum.amount?.toFixed(4), '175.0000');
  assert.equal(await owner.saleBatchAllocation.count({ where: { batchId: lot.id } }), 2);
  const paid = await owner.$queryRaw<{ quantity: number; cash: string; unitCost: string; bin: string; linked: boolean }[]>`
    SELECT e.units AS quantity, p.amount::text AS cash, c.unit_cost::text AS "unitCost", s.stock_location_id AS bin,
      (o.finance_policy_version='RC1:'||${proposalId}::text AND i.quantity=e.units AND i.product_id=${item.id}
        AND i.net_amount=p.amount AND p.amount=o.total_amount AND m.command_id=e.command_id
        AND m.reference_id=o.id AND m.source_id=i.id AND m.type='OUT' AND m.quantity=e.units
        AND sb.quantity=e.units AND sb.batch_id=${lot.id} AND s.delta=-e.units
        AND o.customer_id=${customerId} AND p.method='CASH') AS linked
    FROM stock_reservation_events e
    JOIN orders o ON o.id=e.order_id JOIN order_items i ON i.order_id=o.id JOIN order_payments p ON p.order_id=o.id
    JOIN sale_batch_allocations sb ON sb.order_id=o.id AND sb.order_item_id=i.id
    JOIN inventory_transactions m ON m.id=sb.movement_id JOIN stock_entries s ON s.movement_id=m.id
    JOIN receipt_cost_layers c ON (c.product_id,c.batch_id,c.stock_location_id)=(s.product_id,s.batch_id,s.stock_location_id)
    WHERE e.tenant_id=${tenantId} AND e.store_id=${storeId} AND e.reservation_id=${hold.reservationId}
      AND e.action='FULFILL' ORDER BY e.revision`;
  assert.deepEqual(paid, [{ quantity: 4, cash: '100.0000', unitCost: '10.0001', bin: a.id, linked: true },
    { quantity: 3, cash: '75.0000', unitCost: '10.0001', bin: a.id, linked: true }]);
  assert.equal((await get(operations + '/ledger-replay/' + item.id).expect(200)).body.data.matches, true);
  console.log('RESERVATION_PARTIAL 7→4+3 acknowledged once, 2 allocations 2 OUT 175.0000 no reprice or FEFO substitution');
  const trace = async (id: string) => (await get(operations + '/reservation-replay/' + id).expect(200)).body.data;
  assert.equal((await trace(item.id)).matches, true);
  const outsider = await account('outsider', 'outsider@example.invalid');
  const url = reservations + '/' + hold.reservationId;
  await get(url, token(outsider)).expect(404);
  await post(reservations, mutate(hold.reservationId, 4, 'CANCEL'), token(outsider)).expect(404);
  await get(url).set('x-store-id', randomUUID()).expect(403);
  await get(url, token(user, ['read:products'])).expect(403);
  const detail = (await get(url).expect(200)).body.data;
  assert.equal(detail.history.length, 4);
  assert(!('balanceId' in detail.line));
  for (const row of detail.history) {
    for (const key of ['actorId', 'reason', 'commandId']) assert(!(key in row));
  }
  assert.equal((await get(url + '?beforeRevision=3').expect(200)).body.data.history.length, 2);
  await get(url + '?beforeRevision=0').expect(400);
  assert.deepEqual((await get(reservations).expect(200)).body.data.items, []);
  assert.equal((await get(reservations + '?state=all').expect(200)).body.data.items.length, 1);
  assert.deepEqual((await get(reservations + '?state=all', token(outsider)).expect(200)).body.data.items, []);
  await get(checkout + '/' + delivery.commandId, token(user, ['manage:pos'])).expect(403);
  assert.equal((await get('/pos/checkout-commands/' + delivery.commandId).expect(200)).body.data.status, 'UNKNOWN');
  assert.equal((await get('/pos/package-checkouts/' + delivery.commandId).expect(200)).body.data.status, 'UNKNOWN');
  assert.equal(await basePrisma.stockReservationEvent.count(), 0); // No ambient scope after an HTTP transaction.
  await assert.rejects(owner.stockReservationEvent.updateMany({ where: { tenantId }, data: { remaining: 33 } }), /immutable/);
  assert.equal((await trace(item.id)).matches, true);
  console.log('RESERVATION_SCOPE foreign owner / store / role rejected, log immutable and independent replay balanced');
  const allocation = await owner.saleBatchAllocation.findFirstOrThrow({ where: { orderId: order.id } });
  const actual = { allocationId: allocation.id, quantity: 1, stockLocationId: a.id, observedBatchId: lot.id, reason };
  await operate('returns', actual);
  const quarantine = await owner.stockBalance.findFirstOrThrow({ where: { batchId: lot.id, stockLocationId: a.id, disposition: 'QUARANTINE' } });
  assert.equal(quarantine.quantity, 3);
  assert.equal((await balance(lot.id)).quantity, 0);
  await post(reservations, reserve(item.id, lot.id, 1)).expect(409);
  await post(checkout, fulfill(item.id, hold.reservationId, 4, 1)).expect(409);
  assert.equal((await get(operations + '/ledger-replay/' + item.id).expect(200)).body.data.matches, true);
  assert.equal((await trace(item.id)).matches, true);
  console.log('RESERVATION_RETURN original allocation returned into quarantine, delivered hold stays closed');

  const cancelProduct = await product('AR11-CANCEL');
  const c = await receive(cancelProduct.id, 'CANCEL', a.id, 7);
  const cancellation = reserve(c.productId, c.id, 7);
  const change = (revision: number, action: string) => mutate(cancellation.reservationId, revision, action);
  await ok(reservations, cancellation);
  await ok(reservations, { ...change(1, 'RENEW'), expiresAt: future(20) });
  await post(reservations, change(2, 'EXPIRE')).expect(409);
  await ok(checkout, fulfill(c.productId, cancellation.reservationId, 2, 2), 201);
  await ok(reservations, { ...change(3, 'RELEASE'), quantity: 1 });
  const cancel = change(4, 'CANCEL');
  const receipt = await ok(reservations, cancel);
  assert.deepEqual([receipt.remaining, receipt.delivered, receipt.units], [0, 2, 4]);
  assert.deepEqual(await ok(reservations, cancel), receipt);
  await post(reservations, change(5, 'CANCEL')).expect(409);
  const returned = await balance(c.id);
  assert.deepEqual([returned.quantity, returned.reserved], [5, 0]);
  assert.equal((await trace(c.productId)).matches, true);
  console.log('RESERVATION_RELEASE renew, partial release, cancel remainder, unchanged prior fulfillment');

  const fresh = reserve(c.productId, c.id, 3);
  await ok(reservations, fresh);
  const race = await Promise.all([
    post(reservations, mutate(fresh.reservationId, 1, 'CANCEL')),
    post(checkout, fulfill(c.productId, fresh.reservationId, 1, 2)),
  ]);
  assert.deepEqual(race.map(x => x.status).sort(), race[0].status === 200 ? [200, 409] : [201, 409]);
  if (race[1].status === 201) await ok(reservations, mutate(fresh.reservationId, 2, 'CANCEL'));
  assert.equal((await trace(c.productId)).matches, true);
  const due = { ...reserve(c.productId, c.id, 1), expiresAt: new Date(Date.now() + 800).toISOString() };
  await ok(reservations, due);
  // Hold the same product until the actual deadline. A request started while
  // valid must re-evaluate after waiting for another writer at that row.
  let unblock = () => {};
  const started = new Promise<void>(resolve => { unblock = resolve; });
  const blocker = owner.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM products WHERE id=${c.productId} FOR UPDATE`;
    unblock();
    await waitForContender(tx);
    assert(Date.now() < Date.parse(due.expiresAt));
    await new Promise(r => setTimeout(r, Math.max(0, Date.parse(due.expiresAt) - Date.now()) + 60));
  });
  await started;
  const waiting = post(checkout, fulfill(c.productId, due.reservationId, 1, 1)).expect(409);
  const release = post(reservations, mutate(due.reservationId, 1, 'EXPIRE')).expect(200);
  await Promise.all([blocker, waiting, release]);
  assert.equal((await balance(c.id)).reserved, 0);
  assert.equal((await trace(c.productId)).matches, true);
  await post(reservations, { ...mutate(due.reservationId, 2, 'RENEW'), expiresAt: future(30) }).expect(409);
  console.log('RESERVATION_RACE cancel vs delivery, expiry during lock wait, expired hold cannot revive');

  // Recovery after an interrupted client. Two workers discover the same overdue
  // revision, but the ledger can have only one release. A renewed line is ignored.
  const ending = new Date(Date.now() + 950).toISOString();
  const expired = { ...reserve(c.productId, c.id, 1), expiresAt: ending };
  const renewed = { ...reserve(c.productId, c.id, 1), expiresAt: ending };
  await ok(reservations, expired); await ok(reservations, renewed);
  await ok(reservations, { ...mutate(renewed.reservationId, 1, 'RENEW'), expiresAt: future(25) });
  await new Promise(r => setTimeout(r, Math.max(0, Date.parse(ending) - Date.now()) + 35));
  const worker = { tenantId, storeId, actorId: user.id };
  const pending = (await get(reservations + '?state=due').expect(200)).body.data.items;
  assert.deepEqual(pending.map((row: { reservationId: string }) => row.reservationId), [expired.reservationId]);
  await assert.rejects(expireDueReservations({ ...worker, actorId: outsider.id }), /denied/i);
  assert.equal((await balance(c.id)).reserved, 2);
  let duringHold: Promise<unknown> | undefined;
  try {
    await owner.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM products WHERE id=${c.productId} FOR UPDATE`;
      duringHold = assert.rejects(expireDueReservations(worker), { errorCode: 'RECOVERY_HOLD' });
      await waitForContender(tx);
      await tx.$executeRaw`COMMENT ON DATABASE ar11_reservation IS 'pharmacy-recovery-hold:fixture'`;
    });
    assert.ok(duringHold);
    await duringHold;
    assert.equal((await balance(c.id)).reserved, 2);
    console.log('RESERVATION_HOLD marker applied while worker waited, no release');
  } finally { await owner.$executeRaw`COMMENT ON DATABASE ar11_reservation IS NULL`; }
  await Promise.all([expireDueReservations(worker), expireDueReservations(worker)]);
  assert.equal(await owner.stockReservationEvent.count({ where: { reservationId: expired.reservationId, action: 'EXPIRE' } }), 1);
  assert.deepEqual(await expireDueReservations(worker), { inspected: 0, confirmed: 0, changed: 0 });
  assert.equal((await balance(c.id)).reserved, 1);
  await ok(reservations, mutate(renewed.reservationId, 2, 'CANCEL'));
  assert.equal((await trace(c.productId)).matches, true);
  console.log('RESERVATION_WORKERS due only, renewal protected, two workers and retry produce one release');

  // Keep the product locked until the runtime posts its request, then revoke
  // only the write grant. Live membership is still present when the lock opens.
  const revoked = reserve(c.productId, c.id, 1);
  let executeAfterLock: Promise<number> | undefined;
  const permission = await owner.permission.findFirstOrThrow({ where: { resource: 'orders', action: 'create' } });
  const roleId = 'qa-live-role-' + user.id;
  await owner.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM products WHERE id=${c.productId} FOR UPDATE`;
    executeAfterLock = post(reservations, revoked).then(res => res.status);
    await waitForContender(tx);
    assert.equal((await tx.rolePermission.deleteMany({ where: { roleId, permissionId: permission.id } })).count, 1);
  });
  assert.equal(await executeAfterLock, 403);
  assert.equal(await owner.stockReservation.count({ where: { id: revoked.reservationId } }), 0);
  await owner.rolePermission.create({ data: { roleId, permissionId: permission.id } });
  assert.equal((await balance(c.id)).reserved, 0);
  console.log('RESERVATION_REVOKED role removed while blocked, no claim or occupancy posted');

  // Duplicate claims wait on the unique command write, without entering
  // the product callback. Prove a *real* waiting INSERT before revocation.
  const originalReservation = async () => ({
    card: await owner.stockReservation.findUniqueOrThrow({ where: {
      tenantId_storeId_id: { tenantId, storeId, id: hold.reservationId },
    } }),
    events: await owner.stockReservationEvent.findMany({ where: {
      tenantId, storeId, reservationId: hold.reservationId,
    }, orderBy: { revision: 'asc' } }),
    claim: await owner.checkoutCommand.findFirstOrThrow({ where: {
      tenantId, storeId, kind: 'STOCK_RESERVATION', commandId: hold.commandId,
    } }),
    balance: await balance(lot.id),
  });
  const beforeRetry = await originalReservation();
  let retryWhileRevoking: Promise<{ status: number; body: { data?: unknown } }> | undefined;
  await owner.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE checkout_commands IN SHARE MODE`;
    retryWhileRevoking = post(reservations, hold).then(({ status, body }) => ({ status, body }));
    await waitForContender(tx, true);
    assert.equal((await tx.rolePermission.deleteMany({ where: { roleId, permissionId: permission.id } })).count, 1);
  });
  try {
    const refused = await retryWhileRevoking;
    assert.ok(refused);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.data, undefined);
    await get(receiptUrl).expect(403);
    assert.deepEqual(await originalReservation(), beforeRetry);
  } finally {
    await owner.rolePermission.create({ data: { roleId, permissionId: permission.id } });
  }
  assert.deepEqual(await ok(reservations, hold), { ...stored.body.data.result, commandId: hold.commandId });
  assert.deepEqual((await get(receiptUrl).expect(200)).body.data, stored.body.data);
  assert.deepEqual(await originalReservation(), beforeRetry);
  console.log('RESERVATION_REPLAY_REVOKED waiting retry denied, original returned after re-grant with no changes');

  // Multiple independent claims on one lot share the same occupancy counter.
  const shared = await product('AR11-SHARED');
  const pooled = await receive(shared.id, 'SHARED', a.id, 11);
  const h1 = reserve(shared.id, pooled.id, 3), h2 = reserve(shared.id, pooled.id, 4);
  await ok(reservations, h1);
  await ok(reservations, h2);
  await assert.rejects(owner.stockBalance.update({ where: { id: (await balance(pooled.id)).id },
    data: { reserved: 4 } }), /below committed reservations/);
  await ok('/pos/checkout', sale(shared.id, 1), 201);
  await ok('/orders', { customerId, items: [{ productId: shared.id, quantity: 1 }] }, 201);
  await owner.product.update({ where: { id: shared.id }, data: { stockUnitLabel: '顆' } });
  const packRev = await owner.$transaction(async tx => {
    const pack = await tx.productPackage.create({ data: { tenantId, productId: shared.id } });
    const revision = await tx.productPackageRevision.create({ data: { tenantId, packageId: pack.id, revision: 1,
      label: '包', contents: '兩顆', unitsPerPackage: 2, identifierCount: 1, source: 'TEST_ONLY', reason,
      validFrom: new Date('2020-01-01'), actorId: user.id } });
    await tx.productPackageIdentifier.create({ data: { tenantId, revisionId: revision.id, namespace: 'MANUFACTURER', value: '000002' } });
    return revision;
  });
  const packed = { ...sale(shared.id, 2), payloadVersion: 2,
    cartItems: [{ productId: shared.id, quantity: 2, packageRevisionId: packRev.id, packageCount: 1 }] };
  await ok('/pos/package-checkouts', packed, 201);
  await post('/pos/package-checkouts', { ...packed, commandId: randomUUID() }).expect(400);
  await post('/pos/checkout', sale(shared.id, 1)).expect(400);
  await post('/orders', { customerId, items: [{ productId: shared.id, quantity: 1 }] }).expect(400);
  assert.equal((await balance(pooled.id)).reserved, 7);
  await ok(reservations, { ...mutate(h1.reservationId, 1, 'RELEASE'), quantity: 1 });
  await ok(checkout, fulfill(shared.id, h2.reservationId, 1, 2), 201);
  assert.deepEqual([(await balance(pooled.id)).quantity, (await balance(pooled.id)).reserved], [5, 4]);
  await ok(reservations, mutate(h2.reservationId, 2, 'CANCEL'));
  assert.equal((await balance(pooled.id)).reserved, 2);
  await ok(reservations, mutate(h1.reservationId, 2, 'CANCEL'));
  assert.equal((await trace(shared.id)).matches, true);
  console.log('RESERVATION_SHARED 11 physical, 3+4 held, 1 POS + 1 order + 2 pack, next issue refused');

  // Continue from the persisted due set after the first 25-row pass.
  const pages = await product('AR11-EXPIRY-PAGES');
  const paged = await receive(pages.id, 'PAGED', a.id, 26);
  // This checks the 25+1 cursor and two worker passes, not whether 26
  // serial HTTP requests finish before a single fixture clock expires.
  // Keep each creation window at 2200 ms. Sort the synthetic UUIDs so the
  // two rows across the cursor still have exactly the same expiry.
  const dueSeeds = Array.from({ length: 26 }, () => reserve(pages.id, paged.id, 1))
    .sort((a, b) => a.reservationId < b.reservationId ? -1 : a.reservationId > b.reservationId ? 1 : 0);
  let end = '';
  for (let offset = 0; offset < dueSeeds.length; offset += 6) {
    end = new Date(Date.now() + 2200).toISOString();
    for (const intent of dueSeeds.slice(offset, offset + 6)) {
      await ok(reservations, { ...intent, expiresAt: end });
    }
  }
  await new Promise(r => setTimeout(r, Math.max(0, Date.parse(end) - Date.now()) + 15));
  const query = reservations + '?state=due&productId=' + pages.id;
  const page1 = (await get(query).expect(200)).body.data;
  const page2 = (await get(query + '&after=' + page1.after).expect(200)).body.data;
  assert.deepEqual([page1.items.length, page2.items.length, page2.after], [25, 1, null]);
  assert.equal(new Set([...page1.items, ...page2.items].map(x => x.reservationId)).size, 26);
  assert.deepEqual([page1.items[24].expiresAt, page2.items[0].expiresAt], [end, end]);
  assert.deepEqual([page1.items[24].reservationId, page2.items[0].reservationId],
    [dueSeeds[24].reservationId, dueSeeds[25].reservationId]);
  assert.deepEqual(await expireDueReservations(worker), { inspected: 25, confirmed: 25, changed: 0 });
  assert.equal((await balance(paged.id)).reserved, 1);
  assert.deepEqual(await expireDueReservations(worker), { inspected: 1, confirmed: 1, changed: 0 });
  assert.equal((await balance(paged.id)).reserved, 0);
  assert.equal((await trace(pages.id)).matches, true);
  console.log('RESERVATION_BOUNDED 26 due lines, cursor 25+1, 2 passes, drift 0');

  const gates = await product('AR11-GATES');
  const gated = await receive(gates.id, 'UNAVAILABLE', b.id, 2);
  const blocked = reserve(gates.id, gated.id, 1, b.id);
  await ok(reservations, blocked);
  const batchStatus = (status: string) => ok('/product-batches/' + gated.id + '/status', { status, reason });
  await batchStatus('BLOCKED');
  await post(checkout, fulfill(gates.id, blocked.reservationId, 1, 1)).expect(409);
  await post(reservations, reserve(gates.id, gated.id, 1, b.id)).expect(409);
  await ok(reservations, mutate(blocked.reservationId, 1, 'CANCEL'));
  await batchStatus('RELEASED');
  const archived = reserve(gates.id, gated.id, 1, b.id);
  await ok(reservations, archived);
  await owner.stockLocation.update({ where: { id: b.id }, data: { archivedAt: new Date() } });
  await post(checkout, fulfill(gates.id, archived.reservationId, 1, 1)).expect(409);
  await post('/pos/checkout', sale(gates.id, 1)).expect(400);
  assert.equal((await get('/pos/products/lookup?code=' + gates.sku).expect(200)).body.data[0].eligibleReleasedQuantity, 0);
  await owner.stockLocation.update({ where: { id: b.id }, data: { archivedAt: null } });
  // Simulate the lot's calendar changing overnight on the isolated fixture only.
  await owner.productBatch.update({ where: { id: gated.id }, data: { expiryDate: new Date('2020-01-01T00:00:00Z') } });
  await post(checkout, fulfill(gates.id, archived.reservationId, 1, 1)).expect(409);
  await ok(reservations, mutate(archived.reservationId, 1, 'CANCEL'));
  await post('/pos/checkout', sale(gates.id, 1)).expect(400);
  assert.equal((await trace(gates.id)).matches, true);
  console.log('RESERVATION_GATES blocked, retired bin and expired lot cannot ship; release restores no eligibility');

  for (const mode of ['POS', 'ORDER', 'RESERVE']) {
    const last = await product('AR11-LAST-' + mode);
    const lot = await receive(last.id, 'LAST', a.id, 1);
    const hold = reserve(last.id, lot.id, 1);
    const competitor = mode === 'POS' ? post('/pos/checkout', sale(last.id, 1))
      : mode === 'ORDER' ? post('/orders', { customerId, items: [{ productId: last.id, quantity: 1 }] })
      : post(reservations, { ...hold, commandId: randomUUID(), reservationId: randomUUID() });
    const results = await Promise.all([post(reservations, hold), competitor]);
    assert.equal(results.filter(r => [200, 201].includes(r.status)).length, 1);
    assert.equal(results.filter(r => [400, 409].includes(r.status)).length, 1);
    const left = await balance(lot.id);
    assert.equal(left.quantity - left.reserved, 0);
    assert.equal(left.reserved + await owner.saleBatchAllocation.count({ where: { batchId: lot.id } }), 1);
    assert.equal((await trace(last.id)).matches, true);
    console.log('RESERVATION_LAST_UNIT', mode, results.map(r => r.status).join('/'), 'exactly one winner');
  }
  // Preserve discrepancies from legacy occupancy without silently taking ownership.
  await owner.stockBalance.update({ where: { id: (await balance(gated.id, b.id)).id }, data: { reserved: 1 } });
  const discrepancy = await trace(gates.id);
  assert.deepEqual([discrepancy.matches, discrepancy.rows[0].stored, discrepancy.rows[0].rebuilt], [false, '1', '0']);
  assert.equal((await balance(gated.id, b.id)).reserved, 1);
  console.log('RESERVATION_LEGACY unknown occupancy reported not repaired');
  const pendingHold = reserve(c.productId, c.id, 1);
  await ok(reservations, pendingHold);
  const pendingSale = fulfill(c.productId, pendingHold.reservationId, 1, 1);
  const day = '/daily-settlements/v2/store-days/' + taipeiBusinessDay().date;
  const live = (await get(day).expect(200)).body.data;
  assert.equal(live.unresolved, 0);
  const collected = (await owner.orderPayment.aggregate({ where: { tenantId }, _sum: { amount: true } }))._sum.amount!;
  assert.equal(live.netCash, collected.toString());
  await post(day + '/close', { fingerprint: live.fingerprint }).expect(409);
  await request(server).patch(prefix + '/shifts/' + shift.id + '/close').set('Authorization', auth)
    .send({ closingCash: collected.toNumber() }).expect(200);
  assert.equal((await post(checkout, pendingSale).expect(409)).body.error.code, 'SHIFT_NOT_OPEN');
  const closed = await ok(day + '/close', { fingerprint: live.fingerprint });
  assert.ok(closed.closedId);
  // A synthetic drawer left open by another process must not bypass the closed day.
  const late = await owner.shift.create({ data: { tenantId, staffId: user.id, openedAt: new Date() } });
  const lateSale = { ...pendingSale, shiftId: late.id };
  assert.equal((await post(checkout, lateSale).expect(409)).body.error.code, 'DAY_ALREADY_CLOSED');
  await ok(policyPath, { id: randomUUID(), kind: 'REVOKE', proposalId, reason, expectedRevision: 2 });
  assert.equal((await post(checkout, lateSale).expect(403)).body.error.code, 'STORE_POLICY_REVOKED');
  assert.equal((await balance(c.id)).reserved, 1);
  await ok(reservations, mutate(pendingHold.reservationId, 1, 'CANCEL'));
  assert.equal((await balance(c.id)).reserved, 0);
  assert.deepEqual((await get(day).expect(200)).body.data, closed);
  console.log('RESERVATION_POLICY inactive, proposal, approved, wrong/closed shift, closed day, revoked, original cash reconciled', live.netCash);
  // A real membership in a second store does not expose the primary store's claims.
  const second = await owner.store.create({ data: { tenantId, code: 'OTHER', name: 'Other fixture store' } });
  await owner.storeMembership.create({ data: { tenantId, storeId: second.id, userId: user.id } });
  const visible = await withScopedTransaction({ ...worker, storeId: second.id }, async tx => [
    await tx.stockReservation.count(), await tx.stockReservationEvent.count(),
  ]);
  assert.deepEqual(visible, [0, 0]);
  assert((await withScopedTransaction(worker, tx => tx.stockReservation.count())) > 0);
  console.log('RESERVATION_MEMBERSHIP secondary scope sees no primary lines or revisions');
  console.log('RESERVATION_PASS exercise');
};
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server.close(); await Promise.all([basePrisma.$disconnect(), owner.$disconnect()]);
});
