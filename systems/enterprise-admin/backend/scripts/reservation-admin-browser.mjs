import assert from 'node:assert/strict';
import console from 'node:console';
import { URL } from 'node:url';
import { setTimeout } from 'node:timers';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { chromium, expect } = createRequire(new URL('../../pos-ui/package.json', import.meta.url))('@playwright/test');
const base = '/api/v1/admin/inventory/operations/';
const path = base + 'reservations';
const queue = '/orders?view=reservations';
const entry = '/orders';
const match = 'ORDER-007';
const deadline = '2098-06-25T16:25';
const renewed = '2098-06-26T12:30';
const button = (root, name) => root.getByRole('button', { name, exact: typeof name === 'string' });
const pendingKeys = page => page.evaluate(() => Object.keys(globalThis.sessionStorage).filter(k => k.startsWith('admin.reservation.')));
const settle = page => page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve()))));

async function geometry(page, zoom, widths, dialog, evidence, capture) {
  const area = page.locator(dialog ? '.rv-dialog' : '.rv');
  await expect(area).toBeVisible();
  if (!dialog) await area.getByLabel('顯示範圍').focus();
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 390 ? 420 : 820 });
    await settle(page);
    const size = await area.evaluate(root => {
      const controls = [...root.querySelectorAll('input,select,summary,button')].filter(el => el.getClientRects().length);
      const focused = globalThis.document.activeElement;
      const box = focused.getBoundingClientRect(), frame = root.getBoundingClientRect();
      const visible = root.contains(focused) && box.top >= Math.max(0, frame.top) + 6
        && box.bottom <= Math.min(globalThis.innerHeight, frame.bottom) - 6 && box.left >= 6 && box.right <= globalThis.innerWidth - 6;
      return { focused: visible, viewport: globalThis.innerWidth, doc: globalThis.document.documentElement.scrollWidth, root: root.scrollWidth - root.clientWidth,
        height: Math.min(...controls.map(el => el.getBoundingClientRect().height)),
        width: Math.min(...controls.map(el => el.getBoundingClientRect().width)) };
    });
    assert.ok(Math.abs(size.viewport - width / zoom) <= 2);
    assert.ok(size.doc <= size.viewport + 1 && size.root <= 1, JSON.stringify(size));
    assert.ok(size.focused, 'focused control clipped at ' + width + ' ' + JSON.stringify(size));
    assert.ok(size.width >= 44 && size.height >= 44, JSON.stringify(size));
    if (capture) {
      // Measure the actual focused position first. Scroll only to frame the
      // subsequent screenshot of the figures in the short, zoomed dialog.
      await button(area, '核對保留量').evaluate(node => node.scrollIntoView({ block: 'start' }));
      await settle(page);
    }
    if (capture || [320, 1366].includes(width)) await page.screenshot({
      path: join(evidence, (capture ? capture + '-' : dialog ? 'dialog-' : 'queue-') + width + '-zoom' + zoom + '.png'),
    });
    console.log('PASS geometry', dialog ? 'dialog' : 'queue', width, zoom * 100, JSON.stringify(size));
  }
  await page.setViewportSize({ width: 1366, height: 768 });
}

async function exercise(page, origin, seed, evidence, zoom) {
  const errors = [], requests = [], posts = [];
  page.on('pageerror', error => errors.push(error.name));
  page.on('request', request => {
    const url = new URL(request.url());
    requests.push({ path: url.pathname, method: request.method() });
    if (url.pathname === path && request.method() === 'POST') posts.push(request.postDataJSON());
  });
  page.setDefaultTimeout(7000);
  const login = async account => {
    await page.locator('#login-email').fill(account.email);
    await page.locator('#login-password').fill(account.password);
    await page.locator('#login-submit').click();
    await page.waitForURL(origin + '/dashboard');
  };
  const root = page.locator('.rv'), dialog = page.locator('.rv-dialog');
  const filter = root.getByRole('combobox', { name: '顯示範圍' });
  const create = button(root, '新增保留');
  const open = () => button(root, /^明細/).first().tap();
  const reload = () => button(root, '重新整理').tap();
  const confirm = async label => {
    await button(dialog, '核對' + label).tap();
    await button(dialog, '確認' + label).tap();
    await expect(root.locator('.rv-success')).toContainText('已完成' + label);
  };
  const widths = zoom === 1 ? [1366, 1024, 768, 390, 320] : [1366];
  const endpoint = base + 'reservation-replay/' + seed.product.id;
  const replayCalls = () => requests.filter(row => row.path.startsWith(base + 'reservation-replay/'));
  const replayEvidence = [];
  const pendingImage = () => page.evaluate(() => Object.keys(globalThis.sessionStorage)
    .filter(key => key.startsWith('admin.reservation.')).sort().map(key => [key, globalThis.sessionStorage.getItem(key)]));
  const revoke = async (resource, action) => {
    const removed = await seed.changeRead(false, resource);
    try {
      await action();
    } finally {
      const restored = await seed.changeRead(true, resource);
      assert.equal(restored.permission, 'read:' + resource);
      assert.deepEqual(removed, { ...restored, enabled: false, restored: false, operatorGrants: restored.operatorGrants - 1 });
      assert.equal(restored.restored, true);
      assert.equal(restored.viewerGrants, 2);
      await writeFile(join(evidence, 'revoke-' + resource + '.json'), JSON.stringify({ removed, restored }, null, 2) + '\n',
        { flag: 'wx', mode: 0o600 });
    }
  };
  const readReplay = async (label, input, held, status = 200) => {
    const panel = dialog.getByRole('region', { name: '商品保留量核對' });
    const trigger = button(panel, '核對保留量');
    const success = '各筆保留量與操作軌跡相符。';
    const width = 320 * zoom;
    await expect(trigger).toBeVisible();
    await page.setViewportSize({ width, height: 820 });
    await settle(page);
    const cssWidth = await page.evaluate(() => globalThis.innerWidth);
    assert.ok(Math.abs(cssWidth - 320) <= 2);
    if (status === 200) await expect(panel.locator('dl')).toHaveCount(0);
    else await expect(panel).toContainText(success);
    if (label === 'viewer') {
      await page.keyboard.press('Tab');
      await expect(button(dialog, '關閉')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(trigger).toBeFocused();
    }
    if (input === 'keyboard') {
      await trigger.focus();
      await expect(trigger).toBeFocused();
    }
    await settle(page);
    assert.equal(replayCalls().length, replayEvidence.length, 'replay must require a user action');
    const pending = await pendingImage();
    const baseline = await seed.businessImage();
    assert.ok(baseline.stock_reservation_events.rows > 0 && baseline.checkout_commands.rows > 0);
    const start = requests.length;
    const [response] = await Promise.all([
      page.waitForResponse(row => row.url() === origin + endpoint),
      input === 'keyboard' ? page.keyboard.press('Enter') : trigger.tap(),
    ]);
    assert.equal(response.request().method(), 'GET');
    assert.equal(response.request().postData(), null);
    assert.equal(response.status(), status);
    const body = await response.json();
    if (status === 200) {
      assert.equal(response.headers()['cache-control'], 'private, no-store');
      assert.equal(body.success, true);
      assert.equal(body.data.productId, seed.product.id);
      assert.equal(body.data.matches, true);
      assert.equal(body.data.rows.length, 1);
      const [{ balanceId, batchId, stockLocationId }] = body.data.rows;
      assert.ok(balanceId && batchId && stockLocationId);
      assert.deepEqual(body.data, { productId: seed.product.id, matches: true, rows: [{
        balanceId, batchId, stockLocationId, stored: String(held), rebuilt: String(held), difference: '0', trailMatches: true,
      }] });
      await expect(panel.getByRole('status')).toHaveText(success);
      await expect(panel.getByRole('heading')).toContainText('本店同商品合計 · 1 筆餘額');
      await expect(panel.locator('dt')).toHaveText(['帳上保留', '依紀錄重算', '差額']);
      await expect(panel.locator('dd')).toHaveText([held + ' 顆', held + ' 顆', '0 顆']);
      for (const value of [balanceId, batchId, stockLocationId, seed.product.id, seed.customer.id, seed.customer.name,
        seed.customer.phone, seed.operator.id, seed.viewer.id]) await expect(panel).not.toContainText(value);
      await expect(trigger).toBeFocused();
      await geometry(page, zoom, [width], true, evidence, 'replay-' + label);
    } else {
      assert.equal(status, 403);
      assert.equal(body.success, false);
      assert.equal(body.error.code, 'FORBIDDEN');
      assert.ok(!Object.hasOwn(body, 'data'));
      await expect(root).toContainText('已隱藏資料');
      await expect(root).not.toContainText(match);
      await expect(root).not.toContainText(success);
      await expect(dialog).toHaveCount(0);
      await page.setViewportSize({ width: 1366, height: 768 });
    }
    await settle(page);
    const windowRequests = requests.slice(start);
    const browserWrites = windowRequests.filter(row => row.method !== 'GET').length;
    assert.equal(browserWrites, 0);
    assert.deepEqual(windowRequests.filter(row => row.path.startsWith(base)), [{ method: 'GET', path: endpoint }]);
    assert.ok(JSON.stringify(await pendingImage()) === JSON.stringify(pending), 'pending reservation changed');
    const observed = await seed.businessImage();
    assert.deepEqual(observed, baseline, 'manual replay must not change any business row');
    replayEvidence.push({ label, input, zoom, cssWidth, status: response.status(), held,
      pendingBefore: pending.length, browserWrites, baseline, observed });
    assert.equal(replayCalls().length, replayEvidence.length);
  };
  const saveReplay = async (before, after, order) => {
    assert.deepEqual(after, before);
    assert.deepEqual(replayEvidence.map(item => item.label), order);
    assert.equal(replayCalls().length, order.length);
    await writeFile(join(evidence, 'replay-zoom' + zoom + '.json'), JSON.stringify({
      checks: replayEvidence, unchangedEvents: before.length,
      unchangedPayments: replayEvidence[0].baseline.order_payments.rows,
      unchangedAllocations: replayEvidence[0].baseline.sale_batch_allocations.rows,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('PASS manual replay at 320 CSS px, no writes, unchanged reservation history', zoom, order);
  };
  await page.goto(origin + '/login');
  await login(seed.operator);
  await page.goto(origin + entry);
  await page.getByRole('link', { name: '預訂保留' }).click();
  await expect(page).toHaveURL(origin + queue);
  await expect(create).toBeEnabled();
  assert.equal(requests.filter(req => req.path.endsWith('/crm/customers')).length, 0);
  await create.press('Enter');
  await expect(dialog.getByRole('heading', { name: '新增預訂保留' })).toBeFocused();
  await expect(dialog.getByRole('combobox', { name: '顧客' })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(button(dialog, '關閉')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(button(dialog, '找商品')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
  await filter.tap();
  await expect(filter).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  console.log('PASS Orders entry, focus in, Tab wrap, Escape, immediate touch, no eager CRM', zoom);
  const fill = async () => {
    await create.tap();
    const clients = dialog.getByRole('combobox', { name: '顧客' });
    await clients.selectOption(seed.customer.id);
    await expect(clients.locator('option')).toHaveCount(2);
    await expect(dialog).not.toContainText(seed.customer.name);
    await expect(dialog).not.toContainText(seed.customer.phone);
    await expect(dialog.locator('p').filter({ hasText: seed.customer.id.slice(-8) })).toBeVisible();
    const sku = dialog.getByRole('searchbox');
    await sku.fill(match);
    await sku.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(dialog.getByRole('combobox', { name: '選擇商品' })).toHaveCount(0);
    await sku.press('Enter');
    await dialog.getByRole('combobox', { name: '選擇商品' }).selectOption(seed.product.id);
    const lot = dialog.getByRole('combobox', { name: '指定批次與庫位' });
    await expect(lot.locator('option')).toHaveCount(2);
    await lot.selectOption({ index: 1 });
    await expect(dialog).toContainText(seed.lot);
    await expect(dialog).toContainText('效期 2099-01-01');
    const count = dialog.getByLabel(/數量（/);
    const review = button(dialog, '核對保留');
    await dialog.getByLabel('保留至（台北時間）').fill(deadline);
    await count.fill('1.5');
    await expect(review).toBeDisabled();
    await count.fill('7');
    await count.press('Enter');
    await expect(review).toBeEnabled();
    return review;
  };
  const review = await fill();
  assert.equal(posts.length, 0);
  await geometry(page, zoom, widths, true, evidence);
  if (zoom === 2) {
    await page.keyboard.press('Escape');
    await expect(create).toBeFocused();
    await filter.selectOption('all');
    await expect(root.locator('.rv-list')).toContainText(seed.lot);
    await geometry(page, zoom, widths, false, evidence);
    await open();
    await expect(dialog).toContainText('操作紀錄');
    // The first pass closed all reservations. Its retained event trail still
    // returns a concrete zero balance; an empty result cannot satisfy this.
    const history = 'RESERVE RENEW RELEASE CANCEL RESERVE EXPIRE RESERVE FULFILL FULFILL ACK ACK RESERVE CANCEL';
    const before = await seed.check(7, 0, history);
    await readReplay('closed', 'keyboard', 0);
    await page.keyboard.press('Escape');
    await expect(button(root, /^明細/).first()).toBeFocused();
    await open();
    await readReplay('closed-touch', 'touch', 0);
    await saveReplay(before, await seed.check(7, 0, history), ['closed', 'closed-touch']);
    await page.keyboard.press('Escape');
    await expect(button(root, /^明細/).first()).toBeFocused();
    assert.deepEqual(errors, []);
    assert.equal(posts.length, 0);
    return;
  }

  // Complete the real server POST, then lose only its response to the browser.
  let dropped = false;
  await page.route('**' + path, async route => {
    if (route.request().method() !== 'POST' || dropped) return route.continue();
    dropped = true;
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.abort('failed');
  });
  await review.tap();
  const submit = button(dialog, '確認建立保留');
  await submit.evaluate(node => { node.click(); node.click(); });
  const recover = button(root, '查回原命令');
  await expect(recover).toBeVisible();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].expiresAt, '2098-06-25T08:25:00.000Z');
  const browserKey = await pendingKeys(page);
  assert.equal(browserKey.length, 1);
  const persisted = await page.evaluate(key => globalThis.sessionStorage.getItem(key), browserKey[0]);
  for (const forbidden of [seed.customer.name, seed.customer.phone, seed.customer.id, seed.product.id, posts[0].reason])
    assert.equal(persisted.includes(forbidden), false);
  assert.ok(persisted.includes(posts[0].commandId));
  const heldEvents = await seed.check(14, 7, 'RESERVE');
  await page.reload();
  await expect(create).toBeDisabled();
  await expect(recover).toBeEnabled();
  await page.route('**/reservation-commands/**', route => route.abort('failed'), { times: 1 });
  await recover.tap();
  await expect(root).toContainText('仍未確認');
  await expect(recover).toBeVisible();
  await button(page, '登出').tap();
  await login(seed.viewer);
  await page.goto(origin + queue);
  await expect(root.locator('.rv-list')).toContainText(match);
  await expect(root).not.toContainText(posts[0].commandId);
  await expect(create).toHaveCount(0);
  await open();
  await expect(dialog).toContainText('操作紀錄');
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  await readReplay('viewer', 'touch', 7);
  assert.deepEqual(await seed.check(14, 7, 'RESERVE'), heldEvents);
  await page.keyboard.press('Escape');
  assert.deepEqual(await pendingKeys(page), browserKey);
  await button(page, '登出').tap();
  await login(seed.operator);
  await page.goto(origin + queue);
  await expect(recover).toBeEnabled();
  await revoke('orders', async () => {
    await recover.tap();
    await expect(root).toContainText('已隱藏資料');
    await expect(root).not.toContainText(match);
    assert.deepEqual(await pendingKeys(page), browserKey);
  });
  await page.reload();
  await recover.tap();
  await expect(root.locator('.rv-success')).toContainText('已查回建立保留');
  await expect(root.locator('.rv-list')).toContainText('2098-06-25 16:25');
  await expect(root.locator('.rv-list')).toContainText('效期 2099-01-01');
  assert.deepEqual(await pendingKeys(page), []);
  assert.equal(posts.length, 1);
  await geometry(page, zoom, widths, false, evidence);
  console.log('PASS real lost response and double click, reload, failed read, peer login, revoked role, original digest, one command');

  await open();
  await expect(dialog).toContainText('效期 2099-01-01');
  console.log('PASS 2098-12-31 16:00 UTC is 2099-01-01 Taipei in picker, queue and detail');
  await readReplay('operator', 'keyboard', 7);
  assert.deepEqual(await seed.check(14, 7, 'RESERVE'), heldEvents);
  // The replay route checks products, not the orders permission used above.
  // Keep the original authenticated page and the displayed result until
  // the very same reader requests a fresh check after losing that grant.
  await revoke('products', () => readReplay('revoked', 'touch', null, 403));
  assert.deepEqual(await seed.check(14, 7, 'RESERVE'), heldEvents);
  await page.reload();
  await expect(root.locator('.rv-list')).toContainText(match);
  await open();
  await readReplay('restored', 'touch', 7);
  await saveReplay(heldEvents, await seed.check(14, 7, 'RESERVE'), ['viewer', 'operator', 'revoked', 'restored']);
  assert.equal(posts.length, 1);
  assert.deepEqual(await pendingKeys(page), []);
  await dialog.getByLabel('保留至（台北時間）').fill(deadline);
  await expect(button(dialog, '核對延長期限')).toBeDisabled();
  await dialog.getByLabel('保留至（台北時間）').fill(renewed);
  await confirm('延長期限');
  await expect(root.locator('.rv-list')).toContainText('2098-06-26 12:30');
  await open();
  await dialog.getByLabel('管理未交數量').selectOption('RELEASE');
  await dialog.getByLabel(/數量（/).fill('1');
  await confirm('釋放數量');
  await seed.check(14, 6, 'RESERVE RENEW RELEASE');
  await open();
  await dialog.getByLabel('管理未交數量').selectOption('CANCEL');
  await confirm('取消餘量');
  await expect(root).toContainText('本頁沒有符合');
  let trail = 'RESERVE RENEW RELEASE CANCEL';
  await seed.check(14, 0, trail);
  const expired = await seed.reserve(900);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(expired.expiresAt) - Date.now()) + 80));
  await filter.selectOption('due');
  await expect(root).toContainText('已逾期，待釋放');
  await open();
  await expect(dialog.getByLabel('管理未交數量')).toHaveCount(0);
  await confirm('逾期釋放');
  trail += ' RESERVE EXPIRE';
  await seed.check(14, 0, trail);
  await root.locator('summary').tap();
  await root.getByRole('searchbox').fill(match);
  await button(root, '找商品').tap();
  await root.getByRole('combobox', { name: '選擇商品' }).selectOption(seed.product.id);
  await expect(root).toContainText('只看');
  await button(root, '清除商品').tap();
  await expect(root).not.toContainText('只看');
  console.log('PASS selected product, filter reset');
  console.log('PASS Taipei deadline, renew, release one, cancel six, due-only release, both replays match');

  await filter.selectOption('open');
  await (await fill()).tap();
  await button(dialog, '確認建立保留').tap();
  await expect(root.locator('.rv-success')).toContainText('已完成建立保留');
  const reservationId = posts.at(-1).reservationId;
  await expect(root.locator('.rv-list')).toContainText(match);
  // Force a real stale revision in the preview. Never assume that the original
  // list is still current, even if the order was loaded a moment ago.
  await open();
  await dialog.getByLabel('保留至（台北時間）').fill(renewed);
  await button(dialog, '核對延長期限').tap();
  const first = await seed.deliver(reservationId, 1, 4);
  await button(dialog, '確認延長期限').tap();
  await expect(dialog.getByRole('alert')).toContainText('版本、期限或數量已變更');
  assert.deepEqual(await pendingKeys(page), []);
  await page.keyboard.press('Escape');
  await reload();
  await expect(root).toContainText('部分交付');
  const second = await seed.deliver(reservationId, 2, 3);
  await filter.selectOption('all');
  const completed = root.locator('.rv-list li').filter({ hasText: reservationId.slice(-8) });
  await button(completed, /^明細/).tap();
  await expect(dialog).toContainText(first.id);
  await expect(dialog).toContainText(second.id);
  await button(dialog, '辦理收訖 · 4 顆').tap();
  await expect(dialog).toContainText(first.id);
  await button(dialog, '確認收訖').tap();
  await expect(root.locator('.rv-success')).toContainText(/已完成確認收訖.*第 4 版/u);
  await button(completed, /^明細/).tap();
  await expect(button(dialog, '辦理收訖 · 4 顆')).toHaveCount(0);
  await button(dialog, '辦理收訖 · 3 顆').tap();
  await expect(dialog).toContainText(second.id);
  await button(dialog, '確認收訖').tap();
  await expect(root.locator('.rv-success')).toContainText(/已完成確認收訖.*第 5 版/u);
  trail += ' RESERVE FULFILL FULFILL ACK ACK';
  const events = await seed.check(7, 0, trail);
  assert.deepEqual(events.slice(-2).map(event => event.orderId), [first.id, second.id]);
  assert.equal(requests.filter(req => req.method === 'POST' && (req.path.endsWith('/orders') || req.path.includes('/pos/'))).length, 0);
  console.log('PASS stale revision rejected, authenticated v3 API delivery 4+3, two manual ACKs, only two payments and OUT');

  const competing = await seed.reserve();
  await filter.selectOption('open');
  await expect(root.locator('.rv-list')).toContainText(competing.reservationId.slice(-8));
  await open();
  await dialog.getByLabel('管理未交數量').selectOption('CANCEL');
  await button(dialog, '核對取消餘量').tap();
  await page.route('**' + path, async route => {
    const original = route.request().postDataJSON();
    await seed.post({ ...original, reason: 'Synthetic different intent' });
    await route.continue();
  }, { times: 1 });
  await button(dialog, '確認取消餘量').tap();
  await expect(root).toContainText('原命令衝突');
  await page.reload();
  await expect(root).toContainText('原命令衝突');
  await expect(create).toBeDisabled();
  await expect(recover).toHaveCount(0);
  await seed.check(7, 0, trail + ' RESERVE CANCEL');
  assert.equal(replayCalls().length, 4, 'further detail openings may not trigger product checks');
  assert.deepEqual(errors, []);
  console.log('PASS real command conflict stays frozen across reload, no second change');
}

export async function browserChecks({ seed, origin, chrome, evidence }) {
  for (const zoom of [1, 2]) {
    const profile = await mkdtemp(join(tmpdir(), 'reservation-admin-'));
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
      await exercise(context.pages()[0], origin, seed, evidence, zoom);
    } finally {
      await context?.close();
      await rm(profile, { recursive: true, force: true });
    }
  }
  console.log('PASS isolated Chrome profiles removed');
}
