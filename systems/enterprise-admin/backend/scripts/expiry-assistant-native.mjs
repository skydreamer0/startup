// Opt-in integration leg. Use the existing workbench's synthetic nine-product
// fixture and socket-only owner helper, without its separate performance matrix.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';
import { checkReplenishment, previewSetting, selectPreview } from './replenishment-preview-checks.mjs';

const [bin, chrome, evidence, mode] = process.argv.slice(2);
const withPreview = mode === '--with-replenishment';
assert.ok(!mode || (withPreview && chrome && evidence));
const require = createRequire(import.meta.url);
const path = '/api/v1/admin/extensions/near-expiry-assistant';
const setting = 'PHARMACY_EXPIRY_ASSISTANT';
const select = (storeId, enabled) => {
  process.env[setting] = JSON.stringify({ storeId, enabled, configVersion: 1, config: { previewLimit: 3 } });
};

async function browserChecks(app, seed, owner) {
  const { chromium, expect } = createRequire(new URL('../../pos-ui/package.json', import.meta.url))('@playwright/test');
  const web = express();
  const dist = resolve('../admin-ui/dist');
  assert.ok(existsSync(join(dist, 'index.html')));
  assert.ok(evidence);
  await mkdir(evidence, { recursive: false, mode: 0o700 });
  web.use('/api', (req, res) => { req.url = '/api' + req.url; app(req, res); });
  web.use(express.static(dist));
  web.get(/.*/u, rateLimit({
    windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false,
  }), (_req, res) => res.sendFile('index.html', { root: dist }));
  const server = web.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    await request(server).get('/login').expect(200).expect('Content-Type', /text\/html/u)
      .expect('RateLimit-Limit', '20').expect('RateLimit-Remaining', '19');
    console.log('PASS SPA rate limit 20 per minute, 19 remaining after first navigation');
    for (const zoom of [1, 2]) {
      const profile = await mkdtemp(join(tmpdir(), 'expiry-assistant-'));
      let context;
      try {
        await mkdir(join(profile, 'Default'));
        await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
          partition: { default_zoom_level: { x: Math.log(zoom) / Math.log(1.2) } },
        }));
        context = await chromium.launchPersistentContext(profile, {
          executablePath: chrome, headless: true, hasTouch: true, viewport: { width: 1366, height: 768 },
          timezoneId: 'America/Los_Angeles', args: ['--disable-background-networking'],
        });
        await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        const page = context.pages()[0];
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        page.setDefaultTimeout(6500);
        await page.goto(origin + '/login');
        await page.locator('#login-email').fill(seed.email);
        await page.locator('#login-password').fill(seed.password);
        await page.locator('#login-submit').click();
        await page.waitForFunction(() => !!localStorage.getItem('accessToken'));
        await page.goto(origin + '/inventory?view=workbench');
        const toggle = page.getByRole('button', { name: '效期助理' });
        const panel = page.getByRole('region', { name: '效期助理' });
        select(seed.tenantId, false);
        await toggle.tap();
        await expect(panel).toContainText('本店未啟用');
        await toggle.tap();
        select(seed.tenantId, true);
        await toggle.press('Enter');
        await expect(panel).toContainText('今日到期或已過期 4 顆');
        await expect(panel).toContainText('30 天內到期 7 顆');
        await expect(panel).toContainText('30 天內到期 100 顆');
        await expect(panel).not.toContainText('其他租戶');
        const first = panel.getByRole('listitem').first().getByRole('button');
        await expect(first).toContainText('E 效期邊界');
        for (const width of zoom === 1 ? [1440, 1366, 1180, 1024, 768, 390, 320] : [1366]) {
          await page.setViewportSize({ width, height: 850 });
          await toggle.evaluate(node => node.scrollIntoView({ block: 'start', behavior: 'instant' }));
          // Wait for sticky navigation and the current zoom's paint before capturing.
          await panel.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          const geometry = await panel.evaluate(node => ({
            viewport: innerWidth, document: document.documentElement.scrollWidth, panel: node.scrollWidth - node.clientWidth,
            minHeight: Math.min(...Array.from(node.querySelectorAll('button'), b => b.getBoundingClientRect().height)),
            minWidth: Math.min(...Array.from(node.querySelectorAll('button'), b => b.getBoundingClientRect().width)),
            titleVisible: document.elementFromPoint(node.getBoundingClientRect().left + 8, node.getBoundingClientRect().top + 8) === node,
          }));
          assert.ok(Math.abs(geometry.viewport - width / zoom) <= 2, 'requested native zoom unavailable');
          assert.ok(geometry.document <= geometry.viewport + 1 && geometry.panel <= 1 && geometry.minHeight >= 43.9 && geometry.minWidth >= 43.9 && geometry.titleVisible);
          console.log('VIEW', { width, zoom, ...geometry });
          if (zoom > 1) {
            // Native browser zoom offsets a scrolled image in headless Chrome.
            // Capture from the origin at the same width, then resume the 850px test.
            await page.setViewportSize({ width, height: 2020 });
            await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
          }
          await page.screenshot({ path: join(evidence, 'expiry-' + width + '-' + zoom + 'x.png'), animations: 'disabled' });
          if (zoom > 1) await page.setViewportSize({ width, height: 850 });
        }
        await first.press('Enter');
        const detail = page.getByRole('complementary', { name: 'E 效期邊界' });
        await expect(detail).toBeVisible();
        await expect(page.locator('#iw-detail-title')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(detail).toHaveCount(0);
        await expect(first).toBeFocused();
        const status = page.getByLabel('狀態', { exact: true });
        const applyRisk = async () => {
          await panel.getByRole('button', { name: /今日到期或已過期（1 項）/ }).tap();
          await expect(page.locator('.iw-table tbody tr')).toHaveCount(1);
          await expect(page.locator('.iw-table tbody')).toContainText('E 效期邊界');
          await expect(status).toHaveValue('expired');
          await expect(status).toBeFocused();
        };
        await applyRisk();
        await status.selectOption('all');
        await expect(page.locator('.iw-table tbody tr')).toHaveCount(9);
        await toggle.press('Enter');
        await first.press('Enter');
        await expect(page.locator('#iw-detail-title')).toBeFocused();
        await applyRisk();
        await expect(detail).toHaveCount(0);
        console.log('PASS risk filter retains focus after Escape and while product detail is open', zoom);
        if (withPreview) {
          select(seed.tenantId, false);
          await checkReplenishment({ page, origin, expect, seed, owner, evidence, zoom });
        }
        assert.deepEqual(errors, []);
        console.log('CHROME', await page.evaluate(() => navigator.userAgent));
      } finally {
        await context?.close();
        await rm(profile, { force: true, recursive: true });
        assert.ok(!existsSync(profile));
        console.log('PASS temporary Chrome profile removed', zoom);
      }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
}

let scratch;
await isolated(bin, async ({ cluster, backend, base }) => {
  scratch = base;
  assert.equal(resolve(backend), process.cwd());
  assert.ok(!existsSync('.env') && !process.env.DATABASE_URL && !process.env[setting] && !process.env[previewSetting]);
  const pg = await cluster('overview'), db = 'rc2_inventory_overview';
  await pg.create(db);
  await pg.migrate(db);
  await pg.sql(db, 'CREATE ROLE overview_runtime LOGIN');
  const psql = file => pg.run('psql', [...pg.args, '-Xq', '-d', db, '-v', 'ON_ERROR_STOP=1',
    '-v', 'runtime_role=overview_runtime', '-f', join(backend, 'prisma/roles', file)]);
  await psql('runtime-grants.sql');
  await psql('activate-inventory-ledger.sql');
  const url = role => 'postgresql://' + role + '@localhost/' + db + '?host=' + encodeURIComponent(pg.s);
  Object.assign(process.env, {
    NODE_ENV: 'production', DATABASE_URL: url('overview_runtime'),
    JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(),
  });
  const app = require('../src/app.ts').default;
  const { basePrisma } = require('../src/lib/prisma.ts');
  const { seedWorkbench } = require('./inventory-overview-fixture.ts');
  const owner = new PrismaClient({ datasourceUrl: url('fixture_owner') });
  const server = app.listen(0, '127.0.0.1');
  try {
    const [runtime] = await basePrisma.$queryRaw`SELECT current_user::text AS role, inet_client_addr() IS NULL AS local`;
    assert.deepEqual(runtime, { role: 'overview_runtime', local: true });
    const seed = await seedWorkbench(owner);
    if (withPreview) await owner.product.update({ where: { id: seed.productId }, data: {
      safetyStock: 777, name: 'A 綜合庫存藥品　合成長品名測試用大包裝多批次原廠封裝規格（門市專用）',
    } });
    const { body } = await request(server).post('/api/v1/admin/auth/login')
      .send({ email: seed.email, password: seed.password }).expect(200);
    const auth = 'Bearer ' + body.data.accessToken;
    const read = () => request(server).get(path).set('Authorization', auth);
    const preview = () => request(server).get('/api/v1/admin/extensions/replenishment-preview').set('Authorization', auth);
    // Compare full synthetic facts so in-place changes cannot hide behind
    // stable row counts. This fixture runs only in the owned test database.
    const snapshot = () => Promise.all([
      'product', 'stockBalance', 'productBatch', 'stockEntry', 'inventoryTransaction',
      'saleBatchAllocation', 'order', 'orderItem', 'orderPayment', 'refundFact',
      'receiptCostLayer', 'checkoutCommand',
    ].map(name => owner[name].findMany({ orderBy: { id: 'asc' } })));
    const before = await snapshot();
    assert.equal((await read().expect(200)).body.data.config, null);
    select(seed.otherStoreId, true);
    assert.equal((await read().expect(200)).body.data.config, null);
    await read().set('x-store-id', seed.otherStoreId).expect(403);
    const denials = () => owner.auditLog.findMany({ where: { action: 'MODULE_READ_DENIED' }, orderBy: { resourceId: 'asc' },
      select: { tenantId: true, storeId: true, userId: true, resourceType: true, resourceId: true, reason: true,
        commandId: true, ipAddress: true, userAgent: true, oldValue: true, newValue: true } });
    const denied = resourceId => ({ tenantId: seed.tenantId, storeId: seed.tenantId, userId: seed.actorId,
      resourceType: 'extensions', resourceId, reason: 'DISABLED',
      commandId: null, ipAddress: null, userAgent: null, oldValue: null, newValue: null });
    assert.deepEqual(await denials(), []);
    select(seed.tenantId, false);
    assert.equal((await read().expect(200)).body.data.config, null);
    assert.deepEqual(await denials(), [denied('near-expiry-assistant')]);
    console.log('PASS disabled expiry reader withheld settings and recorded one scoped denial');
    select(seed.tenantId, true);
    assert.equal((await read().expect(200)).body.data.config.previewLimit, 3);
    if (withPreview) {
      assert.equal((await preview().expect(200)).body.data.config, null);
      selectPreview(seed.otherStoreId, true);
      assert.equal((await preview().expect(200)).body.data.config, null);
      await preview().set('x-store-id', seed.otherStoreId).expect(403);
      assert.deepEqual(await denials(), [denied('near-expiry-assistant')]);
      selectPreview(seed.tenantId, false);
      assert.equal((await preview().expect(200)).body.data.config, null);
      assert.deepEqual(await denials(), [denied('near-expiry-assistant'), denied('replenishment-preview')]);
      console.log('PASS disabled preview withheld settings and recorded one independent scoped denial');
      selectPreview(seed.tenantId, true);
      assert.deepEqual((await preview().expect(200)).body.data.config, {});
      assert.equal((await read().expect(200)).body.data.config.previewLimit, 3);
    }
    if (chrome) await browserChecks(app, seed, owner);
    assert.deepEqual(await snapshot(), before);
    console.log('PASS scoped activation and unchanged stock, orders, payments, refunds, cost layers and commands across 12 synthetic tables');

    // An invalid installation or intentional disable must never prevent checkout.
    await owner.customer.create({ data: { tenantId: seed.tenantId, phone: 'WALK_IN' } });
    const shift = await owner.shift.create({ data: { tenantId: seed.tenantId, staffId: seed.actorId } });
    for (const broken of [false, true]) {
      if (broken) process.env[setting] = '{';
      else select(seed.tenantId, false);
      if (withPreview) {
        if (broken) process.env[previewSetting] = '{';
        else selectPreview(seed.tenantId, false);
        await preview().expect(broken ? 503 : 200);
      }
      await read().expect(broken ? 503 : 200);
      await request(server).post('/api/v1/admin/pos/checkout').set('Authorization', auth).send({
        shiftId: shift.id, commandId: randomUUID(), paymentMethod: 'CASH',
        cartItems: [{ productId: seed.productId, quantity: 1 }],
      }).expect(201);
    }
    assert.equal(await owner.order.count(), 2);
    select(seed.tenantId, true);
    if (withPreview) selectPreview(seed.tenantId, true);
    await owner.storeMembership.updateMany({ where: { tenantId: seed.tenantId, userId: seed.actorId }, data: { revokedAt: new Date() } });
    await read().expect(403);
    if (withPreview) await preview().expect(403);
    console.log('PASS checkout on disabled and malformed settings; live membership revocation');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([owner.$disconnect(), basePrisma.$disconnect()]);
  }
});
assert.ok(scratch && !existsSync(scratch));
console.log('PASS disposable PostgreSQL removed');
