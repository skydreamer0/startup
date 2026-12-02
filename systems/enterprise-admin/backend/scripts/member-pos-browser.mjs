import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import express from 'express';
import { PrismaClient } from '@prisma/client';

const require = createRequire(import.meta.url);
const { ownedConnection } = require('./general-order-trace-guards.ts');
const receipt = JSON.parse(readFileSync(process.env.GENERAL_TRACE_OWNERSHIP, 'utf8'));
const { owned, url } = ownedConnection(receipt, process.env, process.cwd());
const pos = path.resolve('../pos-ui');
const assets = path.join(path.dirname(owned.dataDirectory), 'pos-dist');
const { chromium, expect } = createRequire(path.join(pos, 'package.json'))('@playwright/test');
const db = new PrismaClient({ datasources: { db: { url } } });
const { default: api } = require('../src/app.ts');
const { basePrisma } = require('../src/lib/prisma.ts');
const sharedPhone = '000-AR01-SYNTHETIC';

async function businessTableDigests() {
  const tables = await db.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname='public'
    AND tablename <> '_prisma_migrations' ORDER BY tablename`;
  const hashes = {};
  for (const { tablename } of tables) {
    assert.match(tablename, /^[a-z_]+$/);
    const rows = await db.$queryRawUnsafe('SELECT to_jsonb(t)::text AS row FROM "' + tablename + '" t ORDER BY 1');
    hashes[tablename] = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  }
  return hashes;
}

async function startApi(exchanges) {
  const app = express();
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    const route = req.path;
    res.on('finish', () => exchanges.push({ method: req.method, route, status: res.statusCode }));
    return api(req, res, next);
  });
  const indexHtml = readFileSync(path.join(assets, 'index.html'), 'utf8');
  app.use(express.static(assets));
  app.get('/{*route}', (_req, res) => res.type('html').send(indexHtml));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function seedShop(label, permissions) {
  const tenant = await db.tenant.create({ data: {
    name: 'Synthetic shop ' + label, slug: label === 'A' ? 'default' : 'member-b', plan: 'pro',
  } });
  const role = await db.role.create({ data: {
    tenantId: tenant.id, name: 'Cashier', rolePermissions: { create: permissions.map(p => ({ permissionId: p.id })) },
  } });
  const employeeCode = randomUUID();
  const actor = await db.user.create({ data: {
    tenantId: tenant.id, employeeCode, fullName: 'Cashier ' + label, email: randomUUID() + '@example.test',
    passwordHash: 'fixture uses employee code login', userRoles: { create: { roleId: role.id } },
  } });
  const shift = await db.shift.create({ data: { tenantId: tenant.id, staffId: actor.id } });
  const category = await db.productCategory.create({ data: { tenantId: tenant.id, name: '合成類別 ' + label } });
  return { tenantId: tenant.id, staff: { id: actor.id, fullName: actor.fullName, email: actor.email, employeeCode },
    category: { id: category.id, name: category.name }, shiftId: shift.id, employeeCode, label, memberName: '合成會員 ' + label, price: label === 'A' ? 20 : 25 };
}

async function runShop(browser, origin, shop) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (shop.label === 'B' && url.pathname.endsWith('/pos/staff-login')) {
      // Before employee login the non-default shop must be selected explicitly.
      return route.continue({ headers: { ...route.request().headers(), 'x-tenant-id': shop.tenantId } });
    }
    return route.continue();
  });
  const page = await context.newPage();
  await page.goto(origin + '/login');
  await page.getByTestId('login-employee-code-input').fill(shop.employeeCode);
  await page.getByTestId('login-submit-button').click();
  await page.waitForURL(origin + '/');
  await expect(page.getByRole('region', { name: '收銀工具列' })).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('pos_accessToken'));
  assert.ok(token);
  async function http(method, route, status, body) {
    const response = await fetch(origin + '/api/v1/admin' + route, { method,
      headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, status, route);
    return (await response.json()).data;
  }
  assert.equal((await http('GET', '/pos/checkout-context', 200)).tenantId, shop.tenantId);
  const product = await http('POST', '/inventory/products', 201, {
    name: '合成商品 ' + shop.label, sku: 'AR01-LOCAL', categoryId: shop.category.id, costPrice: 8, retailPrice: shop.price, safetyStock: 10,
  });
  const batch = await http('POST', '/product-batches', 201, {
    productId: product.id, batchNumber: 'AR01-IN', expiryDate: '2099-12-31T00:00:00.000Z',
    quantity: 6, costPrice: 8, status: 'RELEASED', reason: '合成資料到貨確認',
  });
  await page.reload();
  const card = page.getByTestId('product-card-' + product.id);
  await expect(card).toBeEnabled();
  async function search() {
    await page.getByLabel('客戶查詢').fill(sharedPhone);
    await page.getByRole('button', { name: '查詢客戶' }).click();
  }
  await search();
  await page.getByRole('button', { name: '新增客戶' }).click();
  await page.getByPlaceholder('姓名（選填）').fill(shop.memberName);
  await page.getByRole('button', { name: '建立', exact: true }).click();
  await expect(page.getByText(shop.memberName, { exact: true })).toBeVisible();
  const member = await db.customer.findFirstOrThrow({ where: { tenantId: shop.tenantId, phone: sharedPhone, name: shop.memberName } });
  await page.getByRole('button', { name: '清除客戶' }).click();
  await search();
  await expect(page.getByText(shop.memberName, { exact: true })).toBeVisible();

  // One historical fixture makes the 25-day personal recommendation observable.
  await db.order.create({ data: {
    tenantId: shop.tenantId, customerId: member.id, totalAmount: shop.price, status: 'completed',
    createdAt: new Date(Date.now() - 26 * 86400000), items: { create: { productId: product.id, quantity: 1, unitPrice: shop.price } },
  } });
  await card.click();
  await page.getByTestId('cart-checkout-button').click();
  await page.getByTestId('payment-tendered-input').fill(String(shop.price));
  const confirmed = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/pos/checkout') && r.request().method() === 'POST');
  await page.getByTestId('payment-confirm-button').click();
  const response = await confirmed;
  assert.equal(response.status(), 201);
  const sale = (await response.json()).data;
  const command = response.request().postDataJSON();
  await expect(page.getByTestId('receipt-modal')).toBeVisible();
  await page.getByTestId('receipt-next-button').click();
  assert.equal(command.customerId, member.id);

  const order = await db.order.findUniqueOrThrow({ where: { id: sale.id },
    include: { items: { include: { batchAllocations: { include: { movement: true } } } }, payments: true } });
  assert.deepEqual([order.tenantId, order.customerId, order.shiftId, order.status, order.paymentStatus, order.totalAmount.toString()],
    [shop.tenantId, member.id, shop.shiftId, 'completed', 'paid', String(shop.price)]);
  assert.deepEqual(order.payments.map(p => [p.tenantId, p.method, p.amount.toString()]), [[shop.tenantId, 'CASH', String(shop.price)]]);
  assert.equal(order.items.length, 1);
  const [item] = order.items;
  assert.deepEqual([item.productId, item.quantity], [product.id, 1]);
  assert.deepEqual(item.batchAllocations.map(a => [a.batchId, a.quantity, a.movement.type, a.movement.quantity, a.movement.referenceId]),
    [[batch.id, 1, 'OUT', 1, order.id]]);
  assert.equal((await db.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity, 5);
  assert.equal((await db.productBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity, 5);
  await context.close();
  return { ...shop, http, member, product, sale, command, evidence: { tenantId: shop.tenantId, memberId: member.id,
    orderId: sale.id, paymentId: order.payments[0].id, paid: order.totalAmount.toString(), commandId: command.commandId,
    batchId: batch.id, saleMovementId: item.batchAllocations[0].movementId, stockAfter: 5 } };
}

async function checkReadback(shop, other) {
  const { http, member, product, sale, command } = shop;
  const staff = await http('GET', '/pos/staff', 200);
  assert.deepEqual(staff, [shop.staff]);
  const shift = await http('GET', '/pos/shift/active', 200);
  assert.deepEqual([shift.id, shift.tenantId, shift.status, shift.staff],
    [shop.shiftId, shop.tenantId, 'OPEN', { id: shop.staff.id, fullName: shop.staff.fullName }]);
  assert.deepEqual(await http('GET', '/pos/categories', 200), [shop.category]);
  const products = await http('GET', '/pos/products?categoryId=' + shop.category.id, 200);
  const exact = await http('GET', '/pos/products/lookup?code=AR01-LOCAL', 200);
  assert.deepEqual(exact, products);
  assert.deepEqual(products.map(row => [row.id, row.category.id, row.stockQuantity, row.eligibleReleasedQuantity]),
    [[product.id, shop.category.id, 5, 5]]);
  assert.deepEqual(await http('GET', '/pos/products?categoryId=' + other.category.id, 200), []);
  const orders = await http('GET', '/pos/orders/today?shiftId=' + shop.shiftId, 200);
  assert.deepEqual(orders.map(row => [row.id, row.items.map(item => item.product.id)]), [[sale.id, [product.id]]]);
  assert.deepEqual(await http('GET', '/pos/orders/today?shiftId=' + other.shiftId, 200), []);
  const detail = await http('GET', '/pos/orders/' + sale.id, 200);
  assert.deepEqual([detail.id, detail.tenantId, detail.customerId, detail.items.length], [sale.id, shop.tenantId, member.id, 1]);
  assert.deepEqual(detail.items[0].batchAllocations.map(row => [row.batch.id, row.movementId, row.quantity]),
    [[shop.evidence.batchId, shop.evidence.saleMovementId, 1]]);
  await http('GET', '/pos/orders/' + other.sale.id, 404);
  const lookup = await http('GET', '/pos/customer-lookup?q=' + encodeURIComponent(sharedPhone), 200);
  assert.deepEqual([lookup.id, lookup.name], [member.id, member.name]);
  assert.equal(lookup.recentPurchases.length, 2);
  assert.ok(lookup.recentPurchases.every(row => row.productId === product.id));
  assert.deepEqual([lookup.recentPurchases[0].purchasedAt, lookup.recentPurchases[0].quantity], [sale.createdAt, 1]);
  const personal = await http('GET', '/pos/recommendations/' + member.id, 200);
  assert.deepEqual(personal.map(row => [row.productId, row.reason]), [[product.id, 'REPLENISHMENT_DUE']]);
  await http('GET', '/pos/recommendations/' + other.member.id, 404);
  const hot = await http('GET', '/pos/recommendations', 200);
  assert.deepEqual(hot.map(row => [row.productId, row.reason]), [[product.id, 'HOT_SELLER']]);
  const forecast = await http('GET', '/pos/reorder-forecast?limit=2', 200);
  assert.deepEqual(forecast.map(row => row.productId), [product.id]);
  const restored = await http('GET', '/pos/checkout-commands/' + command.commandId, 200);
  assert.equal(restored.status, 'SUCCEEDED');
  assert.deepEqual(restored.result, sale);
  assert.deepEqual(await http('POST', '/pos/checkout', 201, command), sale);
  return { ...shop.evidence, recentPurchases: lookup.recentPurchases.length,
    observedCustomerTotals: { purchaseCount: lookup.purchaseCount, totalSpent: lookup.totalSpent } };
}

let browser, server;
try {
  const [identity] = await db.$queryRaw`SELECT current_database() AS name, current_setting('data_directory') AS directory,
    inet_server_port() AS port, (SELECT system_identifier::text FROM pg_control_system()) AS system`;
  assert.deepEqual(identity, { name: owned.database, directory: owned.dataDirectory, port: owned.port, system: owned.systemIdentifier });
  assert.equal(await db.tenant.count(), 0);
  const permissions = [];
  for (const [action, resource] of [['manage', 'pos'], ['read', 'products'], ['create', 'products'], ['release', 'product_batches']]) {
    permissions.push(await db.permission.create({ data: { action, resource } }));
  }
  const exchanges = [];
  server = await startApi(exchanges);
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.MEMBER_POS_CHROMIUM, headless: true, chromiumSandbox: true });
  const first = await runShop(browser, origin, await seedShop('A', permissions));
  const second = await runShop(browser, origin, await seedShop('B', permissions));
  assert.notEqual(first.member.id, second.member.id);
  const before = await businessTableDigests();
  const shops = [await checkReadback(first, second), await checkReadback(second, first)];
  assert.deepEqual(await businessTableDigests(), before);
  writeFileSync(path.join(owned.output, 'member-pos.json'), JSON.stringify({ status: 'PASS', sourceHead: owned.sourceHead,
    browser: browser.version(), shops, unchangedBusinessTables: Object.keys(before).length, exchanges }, null, 2));
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await basePrisma.$disconnect();
  await db.$disconnect();
}
