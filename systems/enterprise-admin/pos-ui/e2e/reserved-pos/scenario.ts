import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

interface SyntheticSale {
  user: { id: string };
  tenantId: string;
  customer: { id: string };
  shift: { id: string };
  lot: { productId: string };
  ordinary: { productId: string };
  reservationId: string;
  employeeCode: string;
  phone: string;
  unitPrice: string;
  renew(): Promise<unknown>;
  revoke(): Promise<unknown>;
  restore(): Promise<unknown>;
  price(value: string): Promise<unknown>;
  closed(value: boolean): Promise<unknown>;
  reconcile(remaining: number, quantities: number[], regular?: number): Promise<void>;
}

export async function exerciseReservedSale(origin: string, evidence: string, state: SyntheticSale) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const prefix = '/api/v1/admin', sale = prefix + '/pos/reserved-checkouts';
  const { employeeCode, phone, unitPrice } = state;
  const browser = await chromium.launch({ executablePath: process.env.TILL_CHROME, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'America/Los_Angeles',
      hasTouch: true, serviceWorkers: 'block', reducedMotion: 'reduce' });
    await context.addInitScript(() => {
      Reflect.deleteProperty(Navigator.prototype, 'usb');
      window.print = () => { throw Error('Unexpected print'); };
    });
    const writes: string[] = [], reads: string[] = [], errors: string[] = [];
    let intercept: 'price' | 'shift' | 'lose' | null = null;
    let lostId = '';
    await context.route('**/*', async route => {
      const req = route.request();
      const { origin: target, pathname } = new URL(req.url());
      if (target !== origin) return route.abort();
      if (pathname.includes('/pos/receipt/')) { errors.push('print'); return route.abort(); }
      if (pathname.startsWith(prefix) && req.method() !== 'GET') {
        writes.push(pathname.slice(prefix.length));
        if (!['/pos/staff-login', '/pos/reserved-checkouts', '/pos/checkout'].includes(pathname.slice(prefix.length))) {
          errors.push('unplanned write'); return route.abort();
        }
      }
      if (pathname.startsWith(sale + '/')) reads.push(pathname.slice(sale.length + 1));
      if (pathname === sale && req.method() === 'POST') {
        const payload = req.postDataJSON();
        assert.equal(payload.payloadVersion, 3);
        assert.equal(payload.customerId, state.customer.id);
        assert.equal(payload.shiftId, state.shift.id);
        assert.equal(payload.reservationId, state.reservationId);
        assert.equal(payload.cartItems.length, 1);
        assert.equal(payload.cartItems[0].productId, state.lot.productId);
        assert(!('payments' in payload || 'salesStaffId' in payload || 'orderDiscountAmount' in payload));
        if (intercept === 'price') {
          intercept = null;
          await state.price('25.0002');
        } else if (intercept === 'shift') {
          intercept = null;
          await state.closed(true);
        } else if (intercept === 'lose') {
          intercept = null;
          const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
          assert.equal(response.status(), 201);
          assert.equal((await response.json()).data.reservation.commandId, payload.commandId);
          lostId = payload.commandId;
          return route.abort('failed');
        }
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6_000);
    page.on('pageerror', err => errors.push(err.name));
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const choose = button('選取批號 LOT-07'), open = button('保留交付');
    const qty = page.getByLabel('本次交付數量', { exact: false });
    const pay = button('核對並收款'), submit = button('收款並交付');
    const check = page.getByRole('checkbox'), cash = page.getByTestId('payment-tendered-input');
    const recovery = page.getByTestId('checkout-recovery');
    const key = 'pos-checkout-intent-v1:' + state.tenantId + ':' + state.user.id;
    const stored = () => page.evaluate(k => localStorage.getItem(k), key);
    async function member() {
      await page.locator('#customer-lookup-input').fill(phone);
      await button('查詢客戶').click();
      await open.waitFor();
      if (await button('關閉訊息').isVisible()) await button('關閉訊息').click();
    }
    async function select(quantity: string) {
      await open.tap(); await choose.tap();
      await qty.fill(quantity);
      await pay.tap();
      await submit.waitFor();
    }
    async function tender() {
      await cash.fill('100.0003');
      assert(await submit.isDisabled() && await check.isDisabled());
      await cash.fill('130');
      await page.getByText('找零：$29.9996 元').waitFor();
      assert(await submit.isDisabled());
      await check.check();
      await cash.fill('130.0000');
      assert(!await check.isChecked());
      await check.check();
    }
    async function layout(label: string) {
      const dialog = page.getByRole('dialog');
      const metrics = await dialog.evaluate(el => {
        const targets = [...el.querySelectorAll('button, input')].map(node => node.getBoundingClientRect());
        return {
          width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth,
          horizontal: [el, ...el.querySelectorAll('*')].filter(node => node instanceof HTMLElement &&
            node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1 && !(node instanceof HTMLInputElement)).length,
          minHeight: Math.min(...targets.map(box => box.height)), minWidth: Math.min(...targets.map(box => box.width)),
          overlap: targets.some((a, i) => targets.slice(i + 1).some(b =>
            Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top))),
        };
      });
      console.log('TILL_LAYOUT', label, JSON.stringify(metrics));
      await dialog.screenshot({ path: join(evidence, label + '.png') });
      assert.equal(metrics.overflow, 0);
      assert.equal(metrics.horizontal, 0);
      assert(metrics.minHeight >= 44 && metrics.minWidth >= 44 && !metrics.overlap);
    }
    await page.goto(origin + '/login');
    await page.getByTestId('login-employee-code-input').fill(employeeCode);
    await page.keyboard.press('Enter');
    await page.getByTestId('product-search-input').waitFor();
    const held = page.getByTestId('product-card-' + state.lot.productId);
    await held.getByText('可出庫候選 0 件').waitFor();
    assert(await held.isDisabled());
    await state.reconcile(7, []);
    console.log('TILL_LOGIN', browser.version(), 'employee code, own active shift, scoped runtime');
    await member();
    for (const control of [page.locator('#customer-lookup-input'), button('查詢客戶'), button('清除客戶'), open]) {
      const box = await control.boundingBox();
      assert(box && box.width >= 44 && box.height >= 44);
    }
    await open.focus(); await page.keyboard.press('Enter');
    await choose.waitFor();
    assert(await page.getByRole('dialog').evaluate(el => document.activeElement === el));
    await page.keyboard.press('Shift+Tab');
    assert(await button('重新查詢').evaluate(el => el === document.activeElement));
    await page.keyboard.press('Tab');
    assert(await button('關閉').evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    assert(await open.evaluate(el => document.activeElement === el));
    await open.click(); await choose.waitFor();
    for (const [width, height] of [[1366,900], [1024,768], [390,844], [320,568]]) {
      await page.setViewportSize({ width, height });
      await layout('list-' + width);
    }
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await layout('list-320-text200');
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await choose.tap(); await button('返回清單').tap();
    assert(await choose.evaluate(el => document.activeElement === el));
    await choose.tap();
    for (const invalid of ['0', '4.0', '-2', '8', '4e0']) {
      await qty.fill(invalid);
      assert(await pay.isDisabled());
    }
    await qty.fill('4');
    await page.keyboard.press('Enter');
    assert(await qty.isVisible());
    assert(await qty.evaluate(el => {
      const parent = el.parentElement!.getBoundingClientRect(), field = el.getBoundingClientRect();
      return field.top >= parent.top && field.bottom <= parent.bottom;
    }));
    await layout('quantity-320');
    await state.renew();
    await pay.tap();
    await page.getByText(/保留、批次或價格已變更/).waitFor();
    await button('關閉').tap();
    assert.deepEqual(writes, ['/pos/staff-login']);
    console.log('TILL_STALE updated revision cannot advance');
    await select('4'); await tender();
    await layout('payment-320');
    await state.revoke();
    await submit.tap();
    await page.getByText(/無法交付。請核對/).waitFor();
    assert.deepEqual(writes, ['/pos/staff-login']);
    await state.restore();
    await button('關閉').tap();
    console.log('TILL_AUTH live revocation blocked before payment');
    await page.setViewportSize({ width: 1024, height: 768 });
    // Another same-origin page owns the one slot. Releasing its lock must
    // never release a queued charge from this page.
    const other = await context.newPage();
    await other.goto(origin + '/index.html');
    await other.evaluate(k => new Promise<void>(ready => {
      void navigator.locks.request(k, () => new Promise<void>(() => ready()));
    }), key);
    await page.bringToFront();
    await select('4'); await tender(); await submit.tap();
    await page.getByText(/無法保存交付意圖/).waitFor();
    await other.close();
    await button('關閉').click();
    assert.deepEqual(writes, ['/pos/staff-login']);
    assert.equal(await stored(), null);
    console.log('TILL_TABS busy checkout lock blocks submission without queuing');
    await select('4');
    await page.keyboard.press('Escape');
    assert(await qty.evaluate(el => document.activeElement === el));
    await pay.click();
    await submit.waitFor();
    await tender();
    intercept = 'shift';
    await submit.tap();
    await page.getByText(/未收款。請重新整理，核對本人班別/).waitFor();
    assert.equal(await stored(), null);
    await state.reconcile(7, []);
    await state.closed(false);
    await button('關閉訊息').click();
    console.log('TILL_SHIFT synthetic close after final read rejects at POST without charge');
    await select('4'); await tender();
    intercept = 'price';
    await submit.tap();
    await page.getByText(/未收款。商品價格已變更/).waitFor();
    assert.equal(await stored(), null);
    await state.reconcile(7, []);
    await state.price(unitPrice);
    await button('關閉訊息').click();
    console.log('TILL_PRICE HTTP 409 after confirmation rejects without sale or frozen replay');
    await select('4'); await tender();
    await layout('payment-1024');
    await submit.focus();
    await page.keyboard.type('12345678');
    await page.keyboard.press('Enter');
    assert.equal(await submit.evaluate(el => el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))), false);
    assert(await submit.isEnabled());
    assert.equal(writes.filter(p => p === '/pos/reserved-checkouts').length, 2);
    intercept = 'lose';
    await page.keyboard.press('Enter');
    await recovery.getByText(/尚未確認保留交付/).waitFor();
    assert(lostId);
    await state.reconcile(3, [4]);
    const frozen = (await stored())!;
    assert.equal(JSON.parse(frozen).payload.commandId, lostId);
    assert(!frozen.includes(phone) && !frozen.includes('合成會員') && !frozen.includes('LOT-07'));
    assert.equal(await button('重送同一意圖').count(), 0);
    await page.reload();
    const query = button('查詢原訂單');
    await query.waitFor();
    assert(await page.getByTestId('product-search-input').isDisabled());
    assert.equal(await button('重送同一意圖').count(), 0);
    await state.revoke();
    // A revoked GET tears down this cashier's page. It must not leave the
    // previous receipt, cart or recovery controls visible to the next user.
    const denied = page.waitForResponse(res => res.request().method() === 'GET'
      && new URL(res.url()).pathname === sale + '/' + lostId);
    await query.click();
    const reply = await denied;
    assert.equal(reply.status(), 403);
    assert.equal((await reply.json()).error.code, 'FORBIDDEN');
    await page.getByRole('heading', { name: '請重新確認登入身分' }).waitFor();
    await page.getByText(/請由原收銀員登入後查回/).waitFor();
    assert.equal(await recovery.count(), 0);
    assert.equal(await page.getByTestId('product-search-input').count(), 0);
    assert.equal(await query.count(), 0);
    assert.equal(await submit.count(), 0);
    assert.deepEqual(reads, [lostId]);
    assert.equal(await stored(), frozen);
    await state.reconcile(3, [4]);
    console.log('TILL_REVOKED forbidden lookup locks the page and preserves the frozen intent');
    await state.restore();
    await page.evaluate(() => localStorage.removeItem('pos_accessToken'));
    await page.reload();
    await page.getByTestId('login-employee-code-input').fill(employeeCode);
    await page.keyboard.press('Enter');
    await query.waitFor();
    assert.equal(await stored(), frozen);
    await query.click();
    await page.getByText('保留交付完成').waitFor();
    assert.deepEqual(reads, [lostId, lostId]);
    assert.equal(await stored(), null);
    assert.equal(await button('列印收據').count(), 0);
    await state.reconcile(3, [4]);
    await layout('receipt-1024');
    await button('下一筆交易').click();
    console.log('TILL_RECOVER dropped 201, reload, revoked GET, re-login and original GET only, order/payment/OUT still one');
    await page.setViewportSize({ width: 390, height: 844 });
    await member(); await select('3');
    await button('信用卡').tap();
    assert(await submit.isDisabled()); await check.check();
    await button('現金').tap();
    assert(!await check.isChecked());
    await button('信用卡').tap(); await check.check();
    await layout('payment-390');
    await submit.tap();
    await page.getByText('保留交付完成').waitFor();
    await page.getByText(/尚餘 0 基本單位/).waitFor();
    await layout('receipt-390');
    assert.equal(await button('列印收據').count(), 0);
    await state.reconcile(0, [4, 3]);
    await button('下一筆交易').click();
    await member(); await open.tap();
    await page.getByText('這位會員目前沒有未結清的保留。').waitFor();
    await button('關閉').tap();
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.getByTestId('product-card-' + state.ordinary.productId).click();
    assert.equal(await open.count(), 0);
    await page.getByTestId('cart-checkout-button').click();
    await cash.fill('5');
    await page.getByTestId('payment-confirm-button').click();
    await page.getByRole('heading', { name: '結帳完成', exact: true }).waitFor();
    await state.reconcile(0, [4, 3], 1);
    assert.deepEqual(writes, ['/pos/staff-login', '/pos/reserved-checkouts', '/pos/reserved-checkouts',
      '/pos/reserved-checkouts', '/pos/staff-login', '/pos/reserved-checkouts', '/pos/checkout']);
    assert.deepEqual(errors, []);
    assert.equal(context.pages().length, 1);
    console.log('TILL_REGRESSION ordinary checkout, no receipt request or print target, no implicit ACK');
    await context.close();
  } finally { await browser.close(); }
}
