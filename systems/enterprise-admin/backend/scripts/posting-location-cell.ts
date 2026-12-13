import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient, type Prisma } from '@prisma/client';
import request from 'supertest';
import app from '../src/app';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { hashPassword } from '../src/lib/password';
import { basePrisma } from '../src/lib/prisma';
import { saleExpiryCutoff } from '../src/lib/batch-expiry';
import { proposalDefaults } from '../src/modules/store-policy/rules';

const url = new URL(process.env.DATABASE_URL!);
assert.equal(url.username, 'reservation_runtime');
assert.equal(url.hostname, 'localhost');
assert.equal(url.pathname, '/ar11_reservation');
assert.match(url.searchParams.get('host') ?? '', /^\/private\/tmp\/phrc-[a-zA-Z0-9]+\/reserve$/);
url.username = 'fixture_owner';
assert.equal(url.href, process.env.MATRIX_OWNER_URL);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.PHARMACY_FINANCE_PROFILE, undefined);
assert.equal(process.env.PHARMACY_RETURN_RELEASE_POLICY, 'TEST_ONLY_D05_V1');
const owner = new PrismaClient({ datasourceUrl: url.href });
const server = app.listen(0, '127.0.0.1');
const prefix = '/api/v1/admin';
const ops = '/inventory/operations/';
const reservations = ops + 'reservations';
const reason = 'Synthetic location acceptance';
const deadline = (ms = 600_000) => new Date(Date.now() + ms).toISOString();
const permissions = ['read:products', 'create:products', 'update:products', 'release:product_batches',
  'create:orders', 'read:orders', 'update:orders', 'manage:pos', 'read:shifts', 'manage:shifts'];

async function blockerPid(tx: Prisma.TransactionClient) {
  return (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
}

// Observe an actual wait in the expected SQL statement, never infer contention
// from a timeout, response order or overlapping promises.
async function blockedBy(blocker: number, table: string, role = 'reservation_runtime') {
  for (let i = 0; i < 160; i++) {
    const rows = await owner.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
        AND usename=${role} AND ${blocker}::int=ANY(pg_blocking_pids(pid))
        AND position(${table} in query)>0`;
    if (rows.length) {
      assert.equal(rows.length, 1);
      console.log('RESERVATION_WAIT', JSON.stringify({ blocker, waiter: rows[0].pid, role, table }));
      return rows[0].pid;
    }
    await delay(10);
  }
  assert.fail('No observed wait on ' + table);
}

async function run() {
  const [acl] = await basePrisma.$queryRaw<Record<string, unknown>[]>`
    SELECT current_user::text AS role,inet_client_addr() IS NULL AND current_setting('listen_addresses')='' AS local,
      has_table_privilege('stores','UPDATE') AS store_write,
      has_table_privilege('stock_locations','UPDATE') AS location_write,
      has_function_privilege('hold_posting_location()','EXECUTE') AS callable,
      has_function_privilege('check_posting_eligibility()','EXECUTE') AS eligible_callable`;
  assert.deepEqual(acl, { role: 'reservation_runtime', local: true, store_write: false, location_write: false,
    callable: false, eligible_callable: false });
  console.log('RESERVATION_ACL', JSON.stringify(acl));
  const tenant = await owner.tenant.create({ data: { slug: 'default', name: reason, plan: 'pro' } });
  const tenantId = tenant.id, storeId = tenant.id;
  const password = randomUUID();
  const user = await owner.user.create({ data: { tenantId, fullName: 'Synthetic',
    email: 'bin@example.invalid', passwordHash: await hashPassword(password) } });
  await grantFixtureRole(owner, tenantId, user.id, permissions);
  const auth = 'Bearer ' + (await request(server).post(prefix + '/auth/login')
    .send({ email: user.email, password }).expect(200)).body.data.accessToken;
  const post = (path: string, input: object) => request(server).post(prefix + path).set('Authorization', auth).send(input);
  const get = async (path: string) => (await request(server).get(prefix + path).set('Authorization', auth).expect(200)).body.data;
  const ok = async (path: string, input: object, status = 200) => {
    const response = await post(path, input);
    assert.equal(response.status, status, JSON.stringify([path, response.status, response.body.error]));
    return response.body.data;
  };
  const operate = (path: string, input: object) => ok(ops + path, { commandId: randomUUID(), ...input });
  const customer = await owner.customer.create({ data: { tenantId, phone: 'BIN', name: reason } });
  const shift = await owner.shift.create({ data: { tenantId, staffId: user.id, openedAt: new Date() } });
  const bin = await owner.stockLocation.create({ data: { tenantId, storeId, code: 'TEST', name: reason } });
  const sku = 'LOC-GUARD';
  const product = await owner.product.create({ data: { tenantId, sku, name: sku, retailPrice: 25, costPrice: 10, stockUnitLabel: '顆' } });
  const productId = product.id, customerId = customer.id, stockLocationId = bin.id;
  const proposalId = randomUUID();
  const policy = '/organization/operating-policy';
  await owner.$executeRaw`INSERT INTO store_policy_officers(tenant_id,store_id,actor_id,office,source)
    VALUES(${tenantId},${storeId},${user.id},'OWNER','isolated location fixture')`;
  await ok(policy, { id: proposalId, kind: 'PROPOSE', expectedRevision: 0, rules: proposalDefaults, reason });
  await ok(policy, { id: randomUUID(), kind: 'ACTIVATE', proposalId, expectedRevision: 1, reason });
  async function approval(quantity: number, reject = false) {
    const line = await operate('purchase-lines', { productId, stockLocationId, orderedQuantity: quantity });
    return operate('receipt-approvals', { purchaseLineId: line.id, lineRevision: 1, batchNumber: 'LOT',
      expiryDate: '2099-01-01T00:00:00.000Z', unitCost: '10.0001', delivered: quantity,
      released: reject ? 0 : quantity, quarantined: 0, pending: 0, rejected: reject ? quantity : 0, sourceRevision: randomUUID() });
  }
  await operate('deliveries', { approvalId: (await approval(10)).id });
  const lot = await owner.productBatch.findFirstOrThrow({ where: { tenantId, storeId, productId } });
  const batchId = lot.id;
  const where = { tenantId, storeId };
  const balance = () => owner.stockBalance.findFirstOrThrow({ where: { ...where, productId, batchId, stockLocationId, disposition: 'RELEASED' } });
  const reserve = (quantity = 1) => ({ action: 'RESERVE', reservationId: randomUUID(), commandId: randomUUID(),
    productId, batchId, stockLocationId, customerId, quantity, expiresAt: deadline(), reason });
  const step = (reservationId: string, expectedRevision: number, action: string) =>
    ({ reservationId, expectedRevision, commandId: randomUUID(), action, reason });
  const sale = (quantity = 1) => ({ commandId: randomUUID(), customerId, shiftId: shift.id,
    cartItems: [{ productId, quantity }], paymentMethod: 'CASH' });
  const ship = (reservationId: string, expectedRevision: number) =>
    ({ ...sale(), payloadVersion: 3, reservationId, expectedRevision, expectedAmount: '25' });
  const checkout = '/pos/checkout', fulfillment = '/pos/reserved-checkouts';

  // Compare full business rows on both sides of every refused write. Exclude
  // only owner-controlled location/store flags and lot status/expiry stimuli.
  async function snapshot() {
    const orderBy = { id: 'asc' as const };
    const records = await owner.$transaction([
      owner.product.findMany({ where: { tenantId }, orderBy }),
      owner.productBatch.findMany({ where, orderBy, select: { id: true, quantity: true, costPrice: true } }),
      owner.stockBalance.findMany({ where, orderBy }), owner.stockEntry.findMany({ where, orderBy }),
      owner.inventoryTransaction.findMany({ where, orderBy }), owner.saleBatchAllocation.findMany({ where, orderBy }),
      owner.order.findMany({ where, orderBy }), owner.orderItem.findMany({ where, orderBy }),
      owner.orderPayment.findMany({ where, orderBy }), owner.checkoutCommand.findMany({ where, orderBy }),
      owner.stockReservation.findMany({ where, orderBy }),
      owner.stockReservationEvent.findMany({ where, orderBy: [{ reservationId: 'asc' }, { revision: 'asc' }] }),
      owner.purchaseLine.findMany({ where, orderBy }), owner.receiptApproval.findMany({ where, orderBy }),
      owner.receiptDelivery.findMany({ where, orderBy }), owner.receiptCostLayer.findMany({ where, orderBy }),
      owner.physicalReturn.findMany({ where, orderBy }),
      owner.$queryRaw`SELECT * FROM receipt_posted_events WHERE tenant_id=${tenantId} ORDER BY event_id`,
    ]);
    return createHash('sha256').update(JSON.stringify(records, (_key, value) =>
      typeof value === 'bigint' ? String(value) : value)).digest('hex');
  }
  async function unchanged(label: string, action: () => Promise<unknown>) {
    const before = await snapshot();
    await action();
    const after = await snapshot();
    assert.equal(after, before, label);
    console.log('RESERVATION_UNCHANGED', JSON.stringify({ label, before, after }));
  }
  const setArchive = (tx: Prisma.TransactionClient, archived: boolean) => tx.stockLocation.update({
    where: { id: stockLocationId }, data: { archivedAt: archived ? new Date() : null } });
  // Read the live wait in this private cluster. A table name alone could
  // match a planning SELECT. Require the relevant UPDATE and lock mode.
  async function waitForDebit(holder: number, table: 'stock_balances' | 'product_batches') {
    const waiter = await blockedBy(holder, table);
    const balanceWrite = table === 'stock_balances';
    const field = balanceWrite ? 'reserved' : 'quantity';
    const witness = await owner.$queryRaw<{ pid: number }[]>`
      SELECT a.pid FROM pg_stat_activity a
      WHERE a.datname=current_database() AND a.usename='reservation_runtime'
        AND a.pid=${waiter}::int AND a.wait_event_type='Lock'
        AND ${holder}::int=ANY(pg_blocking_pids(a.pid))
        AND position('UPDATE' in upper(a.query))>0 AND position(${field} in lower(a.query))>0
        AND position(${table} in lower(a.query))>0
        AND EXISTS (SELECT FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='relation'
          AND l.relation=to_regclass(${table}::text) AND l.mode='RowExclusiveLock'
          AND l.granted=${!balanceWrite}::boolean)`;
    assert.deepEqual(witness, [{ pid: waiter }]);
    console.log('RESERVATION_DEBIT_WAIT', JSON.stringify({ holder, waiter, table, field, granted: !balanceWrite }));
    return waiter;
  }

  // The same lock wait without retirement must not cause a false rejection.
  async function eligibleAfterWait(path: string, input: object, table: string, status: number) {
    let pending!: Promise<request.Response>;
    await owner.$transaction(async tx => {
      const holder = await blockerPid(tx);
      await tx.$queryRaw`SELECT id FROM stock_locations WHERE id=${stockLocationId} FOR NO KEY UPDATE`;
      if (path === fulfillment) {
        // Keep the existing good v3 sale. First block its reservation debit
        // without archiving, then let the same writer reach the entry guard.
        assert.equal(table, 'stock_entries');
        const writer = await owner.$transaction(async early => {
          const blocker = await blockerPid(early);
          await early.$executeRaw`LOCK TABLE stock_balances IN SHARE MODE`;
          pending = post(path, input).then(r => r);
          return waitForDebit(blocker, 'stock_balances');
        });
        const posting = await blockedBy(holder, table);
        assert.equal(posting, writer);
        console.log('RESERVATION_DEBIT_CONTINUES', JSON.stringify({ writer, posting }));
      } else {
        pending = post(path, input).then(r => r);
        await blockedBy(holder, table);
      }
    });
    const res = await pending;
    assert.equal(res.status, status, JSON.stringify([path, res.status, res.body.error]));
    assert.equal(res.body.success, true);
    assert.equal('error' in res.body, false);
    console.log('RESERVATION_ELIGIBLE_WAIT', JSON.stringify({ path, table, status }));
    return res.body.data;
  }
  async function conflict(label: string, path: string, input: object, table: string,
    lock: (tx: Prisma.TransactionClient) => Promise<unknown> = tx => setArchive(tx, true), until?: string) {
    await unchanged(label, async () => {
      let pending!: Promise<request.Response>;
      await owner.$transaction(async tx => {
        const holder = await blockerPid(tx);
        await lock(tx);
        pending = post(path, input).then(r => r);
        await blockedBy(holder, table);
        if (until) {
          assert(Date.now() < Date.parse(until), 'request must reach database lock before deadline');
          await delay(Date.parse(until) - Date.now() + 35);
        }
      });
      const res = await pending;
      assert.equal(res.status, 409, JSON.stringify([label, res.status, res.body.error]));
      const code = path === reservations || path === fulfillment ? 'RESERVATION_INELIGIBLE' : 'CONFLICT';
      assert.equal(res.body.success, false, label);
      assert.equal('data' in res.body, false, label);
      assert.equal(res.body.error.code, code, label);
      if (path === checkout || path === fulfillment) {
        const command = res.body.error.command;
        assert.match(command.requestId, /^[a-f0-9-]{36}$/);
        assert.deepEqual(command, { requestId: command.requestId, code: 'CONFLICT',
          outcomeStatus: 'REJECTED', retryability: 'NONE' });
      }
      console.log('RESERVATION_REJECTED_WAIT', JSON.stringify({ label, table, code }));
    });
  }

  // Keep two pending approvals, one with and one without a physical posting.
  const regular = { commandId: randomUUID(), approvalId: (await approval(1)).id };
  const rejected = { commandId: randomUUID(), approvalId: (await approval(1, true)).id };
  const hold = reserve(4);
  await ok(reservations, hold);
  const charged = sale(2);
  const order = await ok(checkout, charged, 201);
  const partial = ship(hold.reservationId, 1);
  const delivered = await eligibleAfterWait(fulfillment, partial, 'stock_entries', 201);
  assert.deepEqual([delivered.reservation.revision, delivered.reservation.remaining], [2, 3]);
  await unchanged('eligible debit and entry waits preserve the one original receipt', async () => {
    const current = await balance();
    assert.deepEqual([current.quantity, current.reserved], [7, 3]);
    const receipt = await get(fulfillment + '/' + partial.commandId);
    assert.deepEqual([receipt.status, receipt.commandId, receipt.result], ['SUCCEEDED', partial.commandId, delivered]);
    assert.deepEqual(await ok(fulfillment, partial, 201), delivered);
    assert.equal(await owner.orderPayment.count({ where }), 2);
    assert.equal((await owner.orderPayment.aggregate({ where, _sum: { amount: true } }))._sum.amount?.toString(), '75');
    console.log('RESERVATION_DEBIT_ELIGIBLE 7 released, 3 reserved, 2 payments, cash 75');
  });
  const allocation = await owner.saleBatchAllocation.findFirstOrThrow({ where: { ...where, orderId: order.id } });
  const returned = await operate('returns', { allocationId: allocation.id, observedBatchId: batchId, stockLocationId, quantity: 2, reason });
  const release = { commandId: randomUUID(), returnId: returned.id, quantity: 1, reason };
  const removal = { ...release, commandId: randomUUID(), outcome: 'SCRAPPED', evidenceRef: 'isolated inspection' };
  const incoming = { commandId: randomUUID(), allocationId: (await owner.saleBatchAllocation.findFirstOrThrow({
    where: { ...where, orderId: delivered.id } })).id, observedBatchId: null, stockLocationId, quantity: 1, reason };

  async function compareViews(archived: boolean, occupied: number) {
    const gross = (await get('/inventory/stock-reconciliation')).data.find((p: { id: string }) => p.id === productId);
    const page = await get(reservations + '?state=all&productId=' + productId);
    const row = page.items.find((r: { reservationId: string }) => r.reservationId === hold.reservationId);
    assert.equal(page.availabilityVersion, 2);
    assert.deepEqual(page.filter, { state: 'all', productId, after: null });
    assert.equal(row.stockEligible, !archived && row.remaining > 0);
    const pos = (await get('/pos/products/lookup?code=' + sku))[0];
    const overview = (await get(ops + 'overview?q=' + sku)).items[0];
    assert.equal(pos.id, productId);
    assert.equal(overview.id, productId);
    assert.deepEqual([gross.physicalBatchQuantity, gross.eligibleReleasedQuantity, gross.reservedQuantity, gross.availableQuantity], [9, 7, null, null]);
    assert.deepEqual([pos.stockQuantity, pos.eligibleReleasedQuantity], [9, archived ? 0 : 7 - occupied]);
    assert.deepEqual([overview.bookQuantity, overview.reservedQuantity, overview.sellableQuantity,
      overview.reasonCodes.includes('LOCATION_UNKNOWN')], [9, occupied, archived ? null : 7 - occupied, archived]);
    console.log('RESERVATION_READS', JSON.stringify({ archived, occupied, gross: gross.eligibleReleasedQuantity,
      physical: gross.physicalBatchQuantity, pos: pos.eligibleReleasedQuantity, workbench: overview.sellableQuantity, stockEligible: row.stockEligible,
      reasons: overview.reasonCodes }));
  }

  await compareViews(false, 3);
  const refused = sale();
  await conflict('archive before sale', checkout, refused, 'stock_entries');
  assert.equal((await get('/pos/checkout-commands/' + refused.commandId)).status, 'UNKNOWN');
  await compareViews(true, 3);
  await unchanged('receipts survive archival', async () => {
    assert.deepEqual(await ok(checkout, charged, 201), order);
    assert.deepEqual(await ok(fulfillment, partial, 201), delivered);
  });
  const archivedAttempts: [string, object, number][] = [
    [checkout, refused, 400], ['/orders', { customerId, items: [{ productId, quantity: 1 }] }, 400],
    [reservations, reserve(), 409], [fulfillment, ship(hold.reservationId, 2), 409],
    [reservations, { ...step(hold.reservationId, 2, 'RENEW'), expiresAt: deadline(900_000) }, 409],
    [ops + 'purchase-lines', { commandId: randomUUID(), productId, stockLocationId, orderedQuantity: 1 }, 404],
    [ops + 'deliveries', regular, 404], [ops + 'deliveries', rejected, 404], [ops + 'returns', incoming, 404],
    [ops + 'return-releases', release, 404], [ops + 'return-dispositions', removal, 404],
  ];
  for (const [path, payload, status] of archivedAttempts) {
    await unchanged('archived ' + path + ' ' + status, async () => post(path, payload).expect(status));
  }
  await ok(reservations, { ...step(hold.reservationId, 2, 'ACK'), orderId: delivered.id });
  await ok(reservations, { ...step(hold.reservationId, 3, 'RELEASE'), quantity: 1 });
  assert.equal((await balance()).reserved, 2);
  await ok(reservations, step(hold.reservationId, 4, 'CANCEL'));
  await compareViews(true, 0);
  assert.equal((await balance()).reserved, 0);
  await setArchive(owner, false);
  await compareViews(false, 0);

  // Guard deliveries with no movement, transfers back to RELEASED,
  // quarantine intake/removal and new reservations, at their actual insert.
  const blockedReserve = reserve();
  const races: [string, string, object, string][] = [
    ['delivery', ops + 'deliveries', regular, 'stock_entries'],
    ['all rejected', ops + 'deliveries', rejected, 'receipt_deliveries'],
    ['quarantine intake', ops + 'returns', incoming, 'stock_entries'],
    ['inspection transfer', ops + 'return-releases', release, 'stock_entries'],
    ['quarantine removal', ops + 'return-dispositions', removal, 'stock_entries'],
    ['new reservation', reservations, blockedReserve, 'stock_reservation_events'],
  ];
  for (const [label, path, data, table] of races) {
    await conflict('archive before ' + label, path, data, table);
    await setArchive(owner, false);
  }
  await ok(ops + 'deliveries', regular);
  await ok(ops + 'deliveries', rejected);
  await ok(ops + 'return-releases', release);
  await ok(ops + 'return-dispositions', removal);
  await ok(ops + 'returns', incoming);
  assert.deepEqual([(await balance()).quantity, (await balance()).reserved], [9, 0]);

  const tail = reserve(2);
  const held = await eligibleAfterWait(reservations, tail, 'stock_reservation_events', 200);
  assert.deepEqual([held.commandId, held.reservationId, held.revision, held.remaining],
    [tail.commandId, tail.reservationId, 1, 2]);
  const renewal = { ...step(tail.reservationId, 1, 'RENEW'), expiresAt: deadline(900_000) };
  await conflict('archive before renewal', reservations, renewal, 'stock_reservation_events');
  await setArchive(owner, false);
  // Both rejections precede stock_entries. Archive the bin only after
  // position() and before debitSale() reads it again. Separately change
  // the originally visible expiry before the conditional decrement.
  const setExpiry = (tx: Prisma.TransactionClient, expiryDate: Date) =>
    tx.productBatch.update({ where: { id: batchId }, data: { expiryDate } });
  const readBin = () => owner.stockLocation.findUniqueOrThrow({ where: { id: stockLocationId } });
  const readLot = () => owner.productBatch.findUniqueOrThrow({ where: { id: batchId } });
  for (const table of ['stock_balances', 'product_batches'] as const) {
    const early = ship(tail.reservationId, 1);
    const retire = table === 'stock_balances';
    const closed = new Date(+saleExpiryCutoff() - 1);
    const originalBin = await readBin(), originalLot = await readLot();
    assert.equal(originalBin.archivedAt, null);
    assert.equal(originalLot.expiryDate.getTime(), lot.expiryDate.getTime());
    await unchanged('reserved debit refused after waiting on ' + table, async () => {
      const before = await balance();
      assert.deepEqual([before.quantity, before.reserved], [9, 2]);
      let pending!: Promise<request.Response>;
      await owner.$transaction(async tx => {
        const holder = await blockerPid(tx);
        if (retire) await tx.$executeRaw`LOCK TABLE stock_balances IN SHARE MODE`;
        else await setExpiry(tx, closed);
        pending = post(fulfillment, early).then(r => r);
        await waitForDebit(holder, table);
        if (retire) await setArchive(tx, true);
      });
      const response = await pending;
      assert.equal(response.status, 409, JSON.stringify([table, response.status, response.body.error]));
      assert.equal(response.body.success, false);
      assert.equal('data' in response.body, false);
      assert.equal(response.body.error.code, 'RESERVATION_INELIGIBLE');
      const command = response.body.error.command;
      assert.match(command.requestId, /^[a-f0-9-]{36}$/);
      assert.deepEqual(command, { requestId: command.requestId, code: 'CONFLICT',
        outcomeStatus: 'REJECTED', retryability: 'NONE' });
      assert.equal((await readBin()).archivedAt !== null, retire);
      assert.equal((await readLot()).expiryDate.getTime(), (retire ? lot.expiryDate : closed).getTime());
      const absent = { commandId: early.commandId, status: 'UNKNOWN' };
      assert.deepEqual(await get(fulfillment + '/' + early.commandId), absent);
      if (retire) await setArchive(owner, false);
      else await setExpiry(owner, lot.expiryDate);
      assert.deepEqual(await readBin(), originalBin);
      assert.deepEqual(await readLot(), originalLot);
      assert.deepEqual(await get(fulfillment + '/' + early.commandId), absent);
      assert.equal(await owner.checkoutCommand.count({ where: { ...where, commandId: early.commandId } }), 0);
      assert.equal(await owner.stockReservationEvent.count({ where: { ...where, commandId: early.commandId } }), 0);
      const after = await balance();
      assert.deepEqual(after, before);
      console.log('RESERVATION_DEBIT_REJECTED', JSON.stringify({ table, code: response.body.error.code,
        lookup: absent.status, quantity: after.quantity, reserved: after.reserved }));
    });
  }
  const attempted = ship(tail.reservationId, 1);
  await conflict('archive before partial delivery', fulfillment, attempted, 'stock_entries');
  assert.equal((await balance()).reserved, 2);
  await unchanged('no receipt for rolled back commands, earlier receipts unchanged', async () => {
    for (const { commandId, action } of [blockedReserve, renewal]) {
      assert.deepEqual(await get(ops + 'reservation-commands/' + commandId + '?action=' + action),
        { commandId, status: 'UNKNOWN' });
    }
    assert.deepEqual(await get(fulfillment + '/' + attempted.commandId),
      { commandId: attempted.commandId, status: 'UNKNOWN' });
    const original = await get(ops + 'reservation-commands/' + tail.commandId + '?action=RESERVE');
    assert.equal(original.status, 'SUCCEEDED');
    assert.deepEqual({ ...original.result, commandId: original.commandId }, held);
    assert.deepEqual(await ok(reservations, tail), held);
    const prior = await get(fulfillment + '/' + partial.commandId);
    assert.deepEqual([prior.status, prior.commandId, prior.result], ['SUCCEEDED', partial.commandId, delivered]);
  });
  await ok(reservations, step(tail.reservationId, 1, 'CANCEL'));
  await setArchive(owner, false);

  // The original deadline, not just the proposed new one, must survive a
  // lock wait. The location remains open until the subsequent explicit expiry.
  const due = { ...reserve(), expiresAt: deadline(1800) };
  await ok(reservations, due);
  await conflict('renewal after deadline', reservations, { ...step(due.reservationId, 1, 'RENEW'), expiresAt: deadline() },
    'stock_reservation_events', tx => tx.$queryRaw`SELECT id FROM stock_locations WHERE id=${stockLocationId} FOR NO KEY UPDATE`,
    due.expiresAt);
  await setArchive(owner, true);
  await ok(reservations, step(due.reservationId, 1, 'EXPIRE'));
  assert.equal((await balance()).reserved, 0);
  await setArchive(owner, false);

  // A late change to the administrative state must defeat an otherwise valid
  // plan. Only the disposable owner produces the competing maintenance updates.
  const correction = (tx: Prisma.TransactionClient, data: Prisma.ProductBatchUpdateInput) =>
    tx.productBatch.update({ where: { id: batchId }, data });
  await conflict('expiry today after wait', reservations, reserve(), 'stock_reservation_events',
    tx => correction(tx, { expiryDate: new Date(+saleExpiryCutoff() - 1) }));
  await correction(owner, { expiryDate: lot.expiryDate });
  const markStatus = (status: 'BLOCKED' | 'RELEASED') => async (tx: Prisma.TransactionClient) => {
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    await correction(tx, { status });
  };
  await conflict('lot blocked after wait', reservations, reserve(), 'stock_reservation_events', markStatus('BLOCKED'));
  await owner.$transaction(markStatus('RELEASED'));
  await conflict('store archived after wait', reservations, reserve(), 'stock_reservation_events',
    tx => tx.store.update({ where: { id: storeId }, data: { archivedAt: new Date() } }));
  await owner.store.update({ where: { id: storeId }, data: { archivedAt: null } });

  // Opposite order. Stall posting after its stock entry. The location archive
  // must wait behind that exact checkout backend until the sale commits.
  const winning = sale();
  let pending!: Promise<request.Response>, archive!: Promise<unknown>;
  await owner.$transaction(async tx => {
    const holder = await blockerPid(tx);
    await tx.$executeRaw`LOCK TABLE sale_batch_allocations IN SHARE MODE`;
    pending = post(checkout, winning).then(r => r);
    const posting = await blockedBy(holder, 'sale_batch_allocations');
    archive = setArchive(owner, true).then(row => row);
    await blockedBy(posting, 'stock_locations', 'fixture_owner');
  });
  const [won] = await Promise.all([pending, archive]);
  assert.equal(won.status, 201, JSON.stringify(won.body.error));
  assert.equal((await balance()).quantity, 8);
  assert.equal(await owner.orderPayment.count({ where }), 3);
  assert.equal((await owner.orderPayment.aggregate({ where, _sum: { amount: true } }))._sum.amount?.toString(), '100');
  assert.equal(await owner.inventoryTransaction.count({ where: { ...where, type: 'OUT' } }), 3);
  assert.equal((await get(ops + 'ledger-replay/' + productId)).matches, true);
  assert.equal((await get(ops + 'reservation-replay/' + productId)).matches, true);
  await unchanged('winner replays after archive', async () => {
    assert.deepEqual(await ok(checkout, winning, 201), won.body.data);
    await post(checkout, sale()).expect(400);
  });
  console.log('RESERVATION_LOCATION 3 orders, 3 payments, cash 100, 3 OUT, zero occupancy, ledger and reservations match');
  console.log('RESERVATION_PASS locations');
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server.close();
  await Promise.all([basePrisma.$disconnect(), owner.$disconnect()]);
});
