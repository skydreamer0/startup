// Local-only, disposable PostgreSQL and built Admin. No ambient database.
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';
import { browserChecks } from './stock-workspace-browser.mjs';

const [bin, chrome, evidence] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const { stockWorkspace: original } = require('../../packages/contracts/test/fixtures/stock-workspace-535e64b.ts');
const { readStockWorkspace } = require('../../packages/contracts/src/v2/stock-workspace.ts');
const prefix = '/api/v1/admin';
const operations = prefix + '/inventory/operations/';
const endpoint = operations + 'workspace';
const grants = ['read:products', 'read:orders', 'create:products', 'update:products', 'release:product_batches',
  'create:orders', 'manage:pos', 'manage:shifts', 'read:shifts'];
const at = '2098-12-31T16:00:00.000Z';
const lot = 'SYNTHETIC-WORKSPACE-SHELF-VERY-LONG-000314159';
const secret = 'SYNTHETIC-NEVER-PUBLISH';

async function prepare(db, server) {
  const { grantFixtureRole } = require('../src/__tests__/helpers/live-role-fixture.ts');
  const { hashPassword } = require('../src/lib/password.ts');
  const { proposalDefaults } = require('../src/modules/store-policy/rules.ts');
  const tenant = await db.tenant.create({ data: { name: 'Fixture', slug: 'default', plan: 'pro' } });
  const tenantId = tenant.id, storeId = tenant.id, scope = { tenantId, storeId };
  const password = randomUUID(), passwordHash = await hashPassword(password);
  async function account(email, rights) {
    const user = await db.user.create({ data: { tenantId, email, fullName: 'Fixture', passwordHash } });
    await grantFixtureRole(db, tenantId, user.id, rights);
    const login = await request(server).post(prefix + '/auth/login').send({ email, password }).expect(200);
    return { id: user.id, email, password, auth: 'Bearer ' + login.body.data.accessToken };
  }
  const actor = await account('owner@example.invalid', grants);
  const viewer = await account('reader@example.invalid', ['read:products']);
  const report = await account('cost@example.invalid', ['read:products', 'read:reports']);
  const product = await db.product.create({ data: { tenantId, name: '合成庫存工作區', sku: 'STOCK-01', retailPrice: 20, costPrice: 1, stockUnitLabel: '片' } });
  const productId = product.id;
  const shelf = await db.stockLocation.create({ data: { ...scope, code: 'A01', name: '合成藥櫃' } });
  const other = await db.tenant.create({ data: { name: secret, slug: 'other' } });
  const branch = await db.store.create({ data: { tenantId, code: 'branch', name: secret } });
  await db.stockLocation.createMany({ data: [
    { ...scope, code: 'OLD', name: secret, archivedAt: new Date() },
    { tenantId, storeId: branch.id, code: 'OTHER', name: secret },
    { tenantId: other.id, storeId: other.id, code: 'OTHER', name: secret },
  ] });
  const changeRead = async enabled => {
    const roleId = 'qa-live-role-' + actor.id;
    const { id: permissionId } = await db.permission.findFirstOrThrow({ where: { action: 'read', resource: 'products' } });
    if (enabled) await db.rolePermission.create({ data: { roleId, permissionId } });
    else assert.equal((await db.rolePermission.deleteMany({ where: { roleId, permissionId } })).count, 1);
  };
  async function post(path, body, status = 200) {
    const res = await request(server).post(path).set('Authorization', actor.auth).send(body);
    assert.equal(res.status, status, path + ' ' + res.body.error?.code);
    return res.body.data;
  }
  const command = (path, input, status) => post(operations + path, { ...input, commandId: randomUUID() }, status);
  const get = (filter, user = actor) => request(server).get(endpoint).query(filter).set('Authorization', user.auth);
  async function read(filter, user = actor) {
    const result = await get(filter, user).expect(200).expect('Cache-Control', 'private, no-store');
    const rows = result.body.data;
    assert.equal(rows.schemaVersion, 2);
    assert.ok(!JSON.stringify(rows).includes(secret));
    assert.deepEqual(rows.scope, { ...scope, actorId: user.id });
    assert.deepEqual(readStockWorkspace(result.body, user.id, filter, tenantId), rows);
    assert.deepEqual(original.parse(rows).balances.map(b => b.quantity), rows.balances.map(b => b.quantity));
    return rows;
  }
  await request(server).get(endpoint).expect(401);
  await get({ productId }).set('x-store-id', branch.id).expect(403);
  await get({ productId }).set('x-tenant-id', other.id).expect(401);
  for (const query of [{ productId: [productId, productId] }, { orderId: [randomUUID(), randomUUID()] },
    { tenantId }, { storeId: tenantId }, { productId: 'invalid' }, { take: 100 }]) await get(query).expect(400);
  const first = await read({ productId: productId.toUpperCase() });
  assert.deepEqual(first.filter, { productId, orderId: null });
  assert.deepEqual(first.locations, [{ id: shelf.id, code: shelf.code, name: shelf.name }]);
  console.log('PASS authentication, foreign tenant and store, archives, invalid and duplicate filters, normalized IDs');

  await db.customer.create({ data: { tenantId, name: secret, phone: 'WALK_IN' } });
  const shift = await db.shift.create({ data: { tenantId, staffId: actor.id, openedAt: new Date() } });
  const policy = prefix + '/organization/operating-policy';
  await db.$executeRaw`INSERT INTO store_policy_officers(tenant_id,store_id,actor_id,office,source)
    VALUES(${tenantId},${storeId},${actor.id},'OWNER','isolated browser fixture')`;
  const proposalId = randomUUID();
  await post(policy, { id: proposalId, kind: 'PROPOSE', expectedRevision: 0, reason: 'fixture', rules: proposalDefaults });
  await post(policy, { id: randomUUID(), kind: 'ACTIVATE', proposalId, expectedRevision: 1, reason: 'fixture' });
  const order = () => command('purchase-lines', { productId, stockLocationId: shelf.id, orderedQuantity: 10 });
  const receipt = { batchNumber: lot, expiryDate: at, lineRevision: 1, unitCost: '10.0001', delivered: 8, released: 7,
    quarantined: 1, pending: 0, rejected: 0, sourceRevision: secret };
  const approval = await command('receipt-approvals', { ...receipt, purchaseLineId: (await order()).id });
  await command('deliveries', { approvalId: approval.id });
  const sale = await post(prefix + '/pos/checkout', {
    commandId: randomUUID(), shiftId: shift.id, cartItems: [{ productId, quantity: 3 }], paymentMethod: 'CASH',
  }, 201);
  const allocation = await db.saleBatchAllocation.findFirstOrThrow({ where: { tenantId, orderId: sale.id } });
  await command('returns', { allocationId: allocation.id, stockLocationId: shelf.id, observedBatchId: allocation.batchId,
    quantity: 1, reason: secret });
  const filter = { productId, orderId: sale.id };
  const authorized = await read(filter);
  assert.equal(authorized.allocations[0].returnedQuantity, 1);
  assert.equal(authorized.returns[0].disposedQuantity, 0);
  assert.equal(authorized.returns[0].allocationId, allocation.id);
  assert.equal(authorized.costLayers[0].unitCost, '10.0001');
  assert.equal(authorized.approvals[0].unitCost, '10.0001');
  assert.equal(authorized.approvals[0].sourceRevision, undefined);
  assert.equal(authorized.balances.length, 2);
  assert.ok(authorized.balances.every(row => row.expiryDay === '2099-01-01' && row.expiryDate === at &&
    row.lotStatus === 'RELEASED' && row.batchNumber === lot && row.stockLocationId === shelf.id && row.id &&
    row.storeId === tenantId && row.tenantId === tenantId && row.productId === productId));
  const unmatched = await read({ productId, orderId: randomUUID() });
  assert.deepEqual([unmatched.allocations, unmatched.returns, unmatched.balances], [[], [], authorized.balances]);
  await get(filter, viewer).expect(403);
  const restricted = await read({ productId }, viewer);
  assert.deepEqual([restricted.allocations, restricted.returns, restricted.costLayers, restricted.approvals[0].unitCost], [[], [], [], null]);
  assert.deepEqual(restricted.movements.map(m => m.sourceType), ['RECEIPT_DELIVERY']);
  assert.ok(!JSON.stringify(restricted).includes(sale.id));
  const finance = await read({ productId }, report);
  assert.deepEqual([finance.costLayers[0].unitCost, finance.policy.canReceive, finance.policy.canSeeOrders, finance.allocations],
    ['10.0001', false, false, []]);
  // A token issued before the live grant must not silently acquire broader access.
  const readOrders = await db.permission.findFirstOrThrow({ where: { action: 'read', resource: 'orders' } });
  await db.rolePermission.create({ data: { roleId: 'qa-live-role-' + viewer.id, permissionId: readOrders.id } });
  await get(filter, viewer).expect(403);
  console.log('PASS real receipt, sale, physical return, scope/expiry, order filter, hidden costs, reports, token ceiling, old and new readers');

  const draftId = randomUUID(), lineId = randomUUID();
  const source = 'rd1:' + draftId + ':' + lineId + ':1';
  const fields = { productId, baseUnit: '片', batchNumber: lot, expiryDate: '2099-01-01', quantity: '2.00',
    quarantineQuantity: '1', unitCost: '0.2000', note: secret };
  const payload = { title: '私人收貨驗收', lines: [{ id: lineId, reviewed: true, fields }] };
  const save = expectedRevision => request(server).put(prefix + '/receiving-drafts/' + draftId)
    .set('Authorization', actor.auth).send({ expectedRevision, payload }).expect(200);
  await save(0);
  const args = { ...receipt, purchaseLineId: (await order()).id, delivered: 2, released: 1,
    sourceRevision: source, unitCost: fields.unitCost };
  const linked = await command('receipt-approvals', args);
  for (const posted of [false, true]) {
    if (posted) await command('deliveries', { approvalId: linked.id });
    const ws = await read({ productId });
    for (const value of [ws, original.parse(ws)])
      assert.equal(value.approvals.find(a => a.sourceRevision === source)?.posted, posted);
    assert.ok(!JSON.stringify(await read({ productId }, viewer)).includes(draftId));
  }
  await save(1);
  await command('receipt-approvals', { ...args, sourceRevision: source.slice(0, -1) + '2', lineRevision: 2 }, 409);
  assert.equal(await db.receiptDelivery.count(), 2);
  console.log('PASS private rd1 approval preserved for owner through delivery, hidden from peer, duplicate source rejected after revision');

  const large = await db.product.create({ data: { tenantId, name: '合成視窗品項', sku: 'STOCK-02', retailPrice: 20, costPrice: 1 } });
  await snapshotCheck(db, read, { ...scope, productId: large.id }, shelf.id, actor.id);
  return { actor, productId, orderId: sale.id, large: large.id, lot, changeRead,
    draft: '/inventory/operations/receiving/' + draftId + '/' + lineId + '/2' };
}

// One bounded interleaving. The owner changes the two tables after the first
// SELECT but before the second completes. No runtime hook or shared fixture.
async function snapshotCheck(db, read, scope, stockLocationId, actorId) {
  const pick = { productId: scope.productId };
  const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const stamp = new Date('2026-01-01T00:00:00Z');
  const line = n => ({ ...scope, id: id(n), createdAt: stamp, stockLocationId, actorId, orderedQuantity: 1 });
  const row = n => ({ ...scope, id: id(n), stockLocationId, batchId: id(n), disposition: 'QUARANTINE', quantity: 0 });
  const ids = Array.from({ length: 200 }, (_, n) => n + 1);
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
    await tx.purchaseLine.createMany({ data: ids.slice(0, 100).map(line) });
    await tx.productBatch.createMany({ data: [...ids, 201].map(n => ({ ...scope, id: id(n), batchNumber: 'LOT-' + n,
      expiryDate: new Date(at), quantity: 0, costPrice: 10, status: 'QUARANTINE' })) });
    await tx.stockBalance.createMany({ data: ids.map(row) });
  });
  let pending;
  await db.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE stock_balances IN ACCESS EXCLUSIVE MODE`;
    pending = read(pick);
    for (let attempt = 0; ; attempt++) {
      const [wait] = await tx.$queryRaw`SELECT EXISTS(
        SELECT 1 FROM pg_locks WHERE relation='stock_balances'::regclass AND NOT granted AND mode='AccessShareLock'
      ) AS blocked`;
      if (wait.blocked) break;
      assert.ok(attempt < 60, 'expected a bounded in-flight workspace read');
      await delay(25);
    }
    await tx.purchaseLine.create({ data: line(101) });
    await tx.stockBalance.create({ data: row(201) });
  });
  const before = await pending, after = await read(pick);
  for (const [ws, extra] of [[before, false], [after, true]]) {
    assert.deepEqual(ws.balances.map(b => b.id), ids.map(id));
    assert.deepEqual(ws.purchaseLines.map(p => p.id), ids.slice(0, 100).map(n => id((extra ? 102 : 101) - n)));
    assert.deepEqual([ws.hasMore.purchaseLines, ws.hasMore.balances], [extra, extra]);
  }
  assert.ok(Date.parse(before.observedAt) <= Date.parse(after.observedAt));
  console.log('PASS repeatable-read interleaving, 100/200 exact then 101/201, timestamp tie broken by descending ID, sentinel excluded');
}

await isolated(bin, async ({ cluster, backend }) => {
  assert.equal(resolve(backend), process.cwd());
  assert.ok(chrome && evidence && !existsSync('.env') && !process.env.DATABASE_URL && !process.env.PHARMACY_FINANCE_PROFILE);
  const dist = resolve('../admin-ui/dist');
  assert.ok(existsSync(join(dist, 'index.html')));
  await mkdir(evidence, { recursive: false, mode: 0o700 });
  const pg = await cluster('work'), db = 'ar02_work';
  await pg.create(db);
  await pg.migrate(db);
  await pg.sql(db, 'CREATE ROLE workspace_runtime LOGIN');
  for (const file of ['runtime-grants.sql', 'activate-inventory-ledger.sql']) {
    await pg.run('psql', [...pg.args, '-Xq', '-d', db, '-v', 'ON_ERROR_STOP=1',
      '-v', 'runtime_role=workspace_runtime', '-f', join(backend, 'prisma/roles', file)]);
  }
  await pg.sql('postgres', "ALTER DATABASE ar02_work SET timezone TO 'Asia/Taipei'");
  const url = role => 'postgresql://' + role + '@localhost/' + db + '?host=' + encodeURIComponent(pg.s);
  Object.assign(process.env, { NODE_ENV: 'production', TZ: 'America/Los_Angeles', DATABASE_URL: url('workspace_runtime'),
    JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID() });
  const app = require('../src/app.ts').default;
  const { basePrisma } = require('../src/lib/prisma.ts');
  const owner = new PrismaClient({ datasourceUrl: url('fixture_owner') });
  const web = express();
  web.use('/api', (req, res) => { req.url = '/api' + req.url; app(req, res); });
  web.use(express.static(dist));
  web.get(/.*/u, rateLimit({ windowMs: 60000, limit: 30, standardHeaders: true, legacyHeaders: false }),
    (_req, res) => res.sendFile('index.html', { root: dist }));
  const server = web.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    await request(server).get('/login').expect(200).expect('RateLimit-Limit', '30').expect('RateLimit-Remaining', '29');
    const [runtime] = await basePrisma.$queryRaw`SELECT current_user::text AS role, inet_client_addr() IS NULL AS local`;
    assert.deepEqual(runtime, { role: 'workspace_runtime', local: true });
    console.log('PASS private socket, scoped runtime, loopback SPA limit 30 with 29 remaining');
    const seed = await prepare(owner, server);
    const facts = () => Promise.all([owner.receiptApproval.count(), owner.receiptDelivery.count(), owner.inventoryTransaction.count(),
      owner.stockEntry.count(), owner.stockBalance.count(), owner.physicalReturn.count(), owner.order.count(), owner.orderPayment.count()]);
    const before = await facts();
    await browserChecks({ seed, origin, chrome, evidence });
    assert.deepEqual(await facts(), before);
    console.log('PASS browser reads added no receipt, movement, entry, balance, return, order or payment', before.join('/'));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([owner.$disconnect(), basePrisma.$disconnect()]);
  }
});
console.log('PASS private cluster removed');
