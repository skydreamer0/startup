// Opt-in built Admin fixture. Its only database is a disposable private socket.
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';
import { browserChecks } from './reservation-admin-browser.mjs';

const [bin, chrome, evidence] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const prefix = '/api/v1/admin';
const inventory = '/inventory/operations/';
const reason = 'SYNTHETIC pickup';
const access = ['read:orders', 'read:products'];
const grants = [...access, 'read:crm', 'create:orders', 'update:orders', 'create:products', 'update:products',
  'release:product_batches', 'manage:pos', 'read:shifts', 'manage:shifts'];

async function prepare(db, server) {
  const { grantFixtureRole } = require('../src/__tests__/helpers/live-role-fixture.ts');
  const { hashPassword } = require('../src/lib/password.ts');
  const { proposalDefaults } = require('../src/modules/store-policy/rules.ts');
  const tenant = await db.tenant.create({ data: { name: 'Synthetic', slug: 'default', plan: 'pro' } });
  const tenantId = tenant.id, storeId = tenantId;
  const password = randomUUID(), passwordHash = await hashPassword(password);
  async function account(email, permissions) {
    const actor = await db.user.create({ data: { email, fullName: 'Synthetic', tenantId, passwordHash } });
    await grantFixtureRole(db, tenantId, actor.id, permissions);
    return { id: actor.id, email, password };
  }
  const operator = await account('orders@example.invalid', grants);
  const viewer = await account('reader@example.invalid', access);
  const session = await request(server).post(prefix + '/auth/login')
    .send({ email: operator.email, password }).expect(200);
  const auth = 'Bearer ' + session.body.data.accessToken;
  async function post(path, body, status = 200) {
    const res = await request(server).post(prefix + path).set('Authorization', auth).send(body);
    assert.equal(res.status, status, path + ' ' + res.body.error?.code);
    return res.body.data;
  }
  const operate = (path, data) => post(inventory + path, { commandId: randomUUID(), ...data });
  const customer = await db.customer.create({ data: { tenantId, name: '測試顧客甲', phone: '0000002387' } });
  await db.customer.create({ data: { tenantId, name: '匿名散客', phone: 'WALK_IN' } });
  const product = await db.product.create({ data: { tenantId, name: '合成預訂品項 · 只有驗收資料的長品名及基本單位',
    sku: 'ORDER-007', stockUnitLabel: '顆', retailPrice: 25, costPrice: 10 } });
  const productId = product.id, customerId = customer.id;
  const bin = await db.stockLocation.create({ data: { tenantId, storeId, name: 'Test bin', code: 'A-07' } });
  const lot = 'EXAMPLE-LOT-WITH-LONG-IDENTIFIER-000314159';
  const line = await operate('purchase-lines', { productId, stockLocationId: bin.id, orderedQuantity: 16 });
  const approval = await operate('receipt-approvals', {
    purchaseLineId: line.id, lineRevision: 1, batchNumber: lot, expiryDate: '2098-12-31T16:00:00.000Z',
    delivered: 16, released: 14, quarantined: 2, pending: 0, rejected: 0, unitCost: '10.0001', sourceRevision: 'SYNTHETIC-1',
  });
  await operate('deliveries', { approvalId: approval.id });
  const balance = () => db.stockBalance.findFirstOrThrow({ where: { tenantId, storeId, productId, disposition: 'RELEASED' } });
  const batchId = (await balance()).batchId;
  const shift = await db.shift.create({ data: { tenantId, staffId: operator.id, openedAt: new Date() } });
  const policy = '/organization/operating-policy';
  await db.$executeRaw`INSERT INTO store_policy_officers(tenant_id,store_id,actor_id,office,source)
    VALUES(${tenantId},${storeId},${operator.id},'OWNER','isolated browser fixture')`;
  const proposalId = randomUUID();
  await post(policy, { id: proposalId, kind: 'PROPOSE', expectedRevision: 0, reason, rules: proposalDefaults });
  await post(policy, { id: randomUUID(), kind: 'ACTIVATE', proposalId, expectedRevision: 1, reason });
  const reserve = (duration = 600000) => operate('reservations', { action: 'RESERVE', reservationId: randomUUID(),
    customerId, productId, batchId, stockLocationId: bin.id, quantity: 1, expiresAt: new Date(Date.now() + duration).toISOString(), reason });
  const deliver = (reservationId, expectedRevision, quantity) => post('/pos/reserved-checkouts', {
    commandId: randomUUID(), payloadVersion: 3, reservationId, expectedRevision, shiftId: shift.id, customerId,
    paymentMethod: 'CASH', expectedAmount: (25 * quantity).toFixed(4), cartItems: [{ productId, quantity }],
  }, 201);
  // Private fixture only. Read every column in one PG snapshot and keep just
  // per-table counts and hashes. An in-place edit must fail even at zero delta.
  const businessImage = async () => {
    const rows = await db.$queryRaw`
      SELECT * FROM (
        SELECT 'checkout_commands' AS source, to_jsonb(t)::text AS payload FROM checkout_commands AS t
        UNION ALL
        SELECT 'stock_reservations' AS source, to_jsonb(t)::text AS payload FROM stock_reservations AS t
        UNION ALL
        SELECT 'stock_reservation_events' AS source, to_jsonb(t)::text AS payload FROM stock_reservation_events AS t
        UNION ALL
        SELECT 'stock_balances' AS source, to_jsonb(t)::text AS payload FROM stock_balances AS t
        UNION ALL
        SELECT 'stock_entries' AS source, to_jsonb(t)::text AS payload FROM stock_entries AS t
        UNION ALL
        SELECT 'stock_locations' AS source, to_jsonb(t)::text AS payload FROM stock_locations AS t
        UNION ALL
        SELECT 'inventory_transactions' AS source, to_jsonb(t)::text AS payload FROM inventory_transactions AS t
        UNION ALL
        SELECT 'sale_batch_allocations' AS source, to_jsonb(t)::text AS payload FROM sale_batch_allocations AS t
        UNION ALL
        SELECT 'products' AS source, to_jsonb(t)::text AS payload FROM products AS t
        UNION ALL
        SELECT 'product_batches' AS source, to_jsonb(t)::text AS payload FROM product_batches AS t
        UNION ALL
        SELECT 'product_batch_changes' AS source, to_jsonb(t)::text AS payload FROM product_batch_changes AS t
        UNION ALL
        SELECT 'orders' AS source, to_jsonb(t)::text AS payload FROM orders AS t
        UNION ALL
        SELECT 'order_items' AS source, to_jsonb(t)::text AS payload FROM order_items AS t
        UNION ALL
        SELECT 'order_payments' AS source, to_jsonb(t)::text AS payload FROM order_payments AS t
        UNION ALL
        SELECT 'refund_facts' AS source, to_jsonb(t)::text AS payload FROM refund_facts AS t
        UNION ALL
        SELECT 'physical_returns' AS source, to_jsonb(t)::text AS payload FROM physical_returns AS t
        UNION ALL
        SELECT 'shifts' AS source, to_jsonb(t)::text AS payload FROM shifts AS t
      ) AS facts ORDER BY source COLLATE "C", payload COLLATE "C"`;
    const tables = ['checkout_commands',
      'stock_reservations',
      'stock_reservation_events',
      'stock_balances',
      'stock_entries',
      'stock_locations',
      'inventory_transactions',
      'sale_batch_allocations',
      'products',
      'product_batches',
      'product_batch_changes',
      'orders',
      'order_items',
      'order_payments',
      'refund_facts',
      'physical_returns',
      'shifts'];
    return Object.fromEntries(tables.map(table => {
      const values = rows.filter(row => row.source === table).map(row => row.payload);
      return [table, { rows: values.length, sha256: createHash('sha256').update(JSON.stringify(values)).digest('hex') }];
    }));
  };
  const check = async (physical, reserved, actions) => {
    const current = await balance();
    assert.deepEqual([current.quantity, current.reserved], [physical, reserved]);
    const events = await db.stockReservationEvent.findMany({ orderBy: { occurredAt: 'asc' } });
    assert.deepEqual(events.map(event => event.action), actions.split(' '));
    const outbound = events.filter(event => event.action === 'FULFILL').length;
    assert.equal(await db.inventoryTransaction.count({ where: { type: 'OUT' } }), outbound);
    assert.equal(await db.saleBatchAllocation.count(), outbound);
    assert.equal(await db.orderPayment.count(), outbound);
    assert.equal(await db.order.count(), outbound);
    for (const path of ['reservation-replay/', 'ledger-replay/']) {
      const replay = await request(server).get(prefix + inventory + path + productId).set('Authorization', auth).expect(200);
      assert.equal(replay.body.data.matches, true);
    }
    return events;
  };
  // Restrict the temporary revoke to this fixture's one operator. The second
  // account must keep its read-only set throughout both browser checks.
  const roleId = 'qa-live-role-' + operator.id, viewerRole = 'qa-live-role-' + viewer.id;
  const roleImage = tx => tx.rolePermission.findMany({
    where: { roleId: { in: [roleId, viewerRole] } }, select: { roleId: true, permissionId: true },
    orderBy: [{ roleId: 'asc' }, { permissionId: 'asc' }],
  });
  const original = await roleImage(db);
  assert.equal(original.filter(r => r.roleId === roleId).length, grants.length);
  assert.equal(original.filter(r => r.roleId === viewerRole).length, access.length);
  const changeRead = async (enabled, resource = 'orders') => {
    assert.equal(typeof enabled, 'boolean');
    assert.ok(resource === 'orders' || resource === 'products');
    return db.$transaction(async tx => {
      assert.equal(await tx.role.count({ where: { id: roleId, tenantId, isSystem: false, deletedAt: null } }), 1);
      assert.deepEqual(await tx.userRole.findMany({ where: { roleId }, select: { tenantId: true, userId: true } }),
        [{ tenantId, userId: operator.id }]);
      const { id: permissionId } = await tx.permission.findFirstOrThrow({ where: { action: 'read', resource } });
      const removed = original.filter(row => row.roleId !== roleId || row.permissionId !== permissionId);
      assert.equal(removed.length, original.length - 1);
      assert.deepEqual(await roleImage(tx), enabled ? removed : original);
      if (enabled) await tx.rolePermission.create({ data: { roleId, permissionId } });
      else assert.equal((await tx.rolePermission.deleteMany({ where: { roleId, permissionId } })).count, 1);
      const current = await roleImage(tx);
      assert.deepEqual(current, enabled ? original : removed);
      return { permission: 'read:' + resource, enabled,
        operatorGrants: current.filter(row => row.roleId === roleId).length,
        viewerGrants: current.filter(row => row.roleId === viewerRole).length, restored: enabled };
    });
  };
  return { operator, viewer, product, customer, lot, reserve, deliver, check, changeRead, businessImage,
    post: data => operate('reservations', data) };
}

await isolated(bin, async ({ cluster, backend }) => {
  assert.equal(resolve(backend), process.cwd());
  assert.ok(chrome && evidence && !existsSync('.env') && !process.env.DATABASE_URL && !process.env.PHARMACY_FINANCE_PROFILE);
  const dist = resolve('../admin-ui/dist');
  assert.ok(existsSync(join(dist, 'index.html')));
  await mkdir(evidence, { recursive: false, mode: 0o700 });
  const pg = await cluster('admin'), db = 'ar11_admin';
  await pg.create(db);
  await pg.migrate(db);
  await pg.sql(db, 'CREATE ROLE admin_orders_runtime LOGIN');
  for (const file of ['runtime-grants.sql', 'activate-inventory-ledger.sql']) {
    await pg.run('psql', [...pg.args, '-Xq', '-d', db, '-v', 'ON_ERROR_STOP=1',
      '-v', 'runtime_role=admin_orders_runtime', '-f', join(backend, 'prisma/roles', file)]);
  }
  await pg.sql('postgres', "ALTER DATABASE ar11_admin SET timezone TO 'Asia/Taipei'");
  const url = role => 'postgresql://' + role + '@localhost/' + db + '?host=' + encodeURIComponent(pg.s);
  Object.assign(process.env, { NODE_ENV: 'production', TZ: 'America/Los_Angeles', DATABASE_URL: url('admin_orders_runtime'),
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
    assert.deepEqual(runtime, { role: 'admin_orders_runtime', local: true });
    console.log('PASS private socket, scoped runtime, loopback SPA limit 30 with 29 remaining');
    const seed = await prepare(owner, server);
    await browserChecks({ seed, origin, chrome, evidence });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([owner.$disconnect(), basePrisma.$disconnect()]);
  }
});
console.log('PASS private cluster removed');
