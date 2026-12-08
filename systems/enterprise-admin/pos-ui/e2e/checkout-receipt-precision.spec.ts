import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

// Real browser against the built POS. All API responses are synthetic.
// No store, live checkout, payment terminal, printer or physical scanner.
const scope = { tenantId: 'test-tenant', userId: 'test-cashier' };
const product = { id: '11111111-1111-4111-8111-111111111111', name: '合成商品', sku: '4711234', retailPrice: '20.49', stockQuantity: 10 };
const shift = { id: '22222222-2222-4222-8222-222222222222', status: 'OPEN', openedAt: '2026-10-06T00:00:00Z', staff: { id: scope.userId, fullName: '合成收銀員' } };

for (const [title, recovery, exactTender] of [
  ['fractional cash sale preserves receipt and returns to search', false, false],
  ['recovered receipt without shift owns keys and restores opening focus', true, false],
  ['three 1.10 items accept exact cash, not a real underpayment', false, true],
] as const) test(title, async ({ page }) => {
  const p = exactTender ? { ...product, retailPrice: '1.10' } : product;
  const receipt = { id: '33333333-3333-4333-8333-333333333333', orderNumber: 'POS-20261006-00001',
    totalAmount: exactTender ? '3.3' : '61.47', paymentMethod: 'CASH',
    items: [{ productId: p.id, quantity: 3, unitPrice: p.retailPrice, finalUnitPrice: p.retailPrice }] };
  let posts = 0, prints = 0, command = '', noShift = false;
  const commands: string[] = [];
  const successfulPostCount = exactTender ? 2 : 1;
  const unexpectedWrites: string[] = [];
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = [];
    if (path.endsWith('/pos/checkout') && route.request().method() === 'POST') {
      posts++; command = route.request().postDataJSON().commandId;
      commands.push(command);
      if (exactTender && posts === 1) return route.fulfill({
        status: 422,
        json: { success: false, error: { code: 'INVALID_EXACT_AMOUNT', command: {
          code: 'VALIDATION', requestId: 'synthetic-invalid-amount', retryability: 'NONE', outcomeStatus: 'REJECTED',
        } } },
      });
      if (recovery) { noShift = true; return route.abort('connectionreset'); }
      data = receipt;
    } else if (route.request().method() !== 'GET') unexpectedWrites.push(path);
    else if (path.endsWith('/pos/checkout-context')) data = scope;
    else if (path.endsWith('/pos/products')) data = [p];
    else if (path.endsWith('/pos/shift/active')) data = noShift ? null : shift;
    else if (path.endsWith('/pos/staff')) data = [shift.staff];
    else if (path.includes('/pos/checkout-commands/')) {
      expect(path).toContain(command);
      const payloadHash = createHash('sha256').update(JSON.stringify({ version: 1, shiftId: shift.id, customerId: null, salesStaffId: scope.userId,
        cartItems: [{ productId: p.id, quantity: 3, discountRate: 0 }], paymentMethod: 'CASH', payments: [], orderDiscountAmount: 0, orderDiscountNote: '' })).digest('hex');
      data = { status: 'SUCCEEDED', commandId: command, payloadHash, result: receipt };
    } else if (path.includes('/pos/receipt/')) {
      prints++; data = { buffer: Buffer.from('Synthetic RC.1 receipt').toString('base64') };
    }
    return route.fulfill({ json: { success: true, data } });
  });
  await page.addInitScript((userId: string) => {
    localStorage.setItem('pos_accessToken', 'header.' + btoa(JSON.stringify({ userId })) + '.signature');
    // Stub only the hardware boundary; track the exact print/drawer calls without
    // enabling physical devices or invoking a native permission/print dialog.
    const effects = { print: 0, drawer: 0 };
    Object.defineProperty(window, 'receiptEffects', { value: effects });
    const device = {
      configuration: { interfaces: [{ alternates: [{ endpoints: [{ direction: 'out', endpointNumber: 1 }] }] }] },
      open: async () => {}, claimInterface: async () => {}, close: async () => {},
      transferOut: async (_endpoint: number, bytes: Uint8Array) => {
        if (bytes[0] === 0x1b && bytes[1] === 0x70) effects.drawer++;
        else effects.print++;
      },
    };
    const usb = Object.assign(new EventTarget(), { getDevices: async () => [device] });
    Object.defineProperty(navigator, 'usb', { value: usb });
  }, scope.userId);
  const hardwareEffects = () => page.evaluate(() => Reflect.get(window, 'receiptEffects'));
  await page.goto('/');
  for (let i=0; i<3; i++) await page.getByTestId('product-card-' + p.id).click();
  await expect(page.getByText(exactTender ? '@$1.1' : '@$20.49', { exact: true })).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText('$' + receipt.totalAmount);
  await page.getByTestId('cart-checkout-button').click();
  const payment = page.getByRole('dialog', { name: '確認結帳' });
  await expect(payment.getByText('$' + receipt.totalAmount + ' 元', { exact: true })).toBeVisible();
  const tendered = payment.getByRole('spinbutton'), confirm = payment.getByTestId('payment-confirm-button');
  if (exactTender) {
    await tendered.fill('4');
    await expect(payment.getByText('找零：$0.7 元')).toBeVisible();
    for (const underpayment of ['3.29', '3.2999', '3.299999999999999999']) {
      await tendered.fill(underpayment);
      await expect(confirm).toBeDisabled();
      expect(posts).toBe(0);
    }
  }
  await tendered.fill(exactTender ? '3.30' : '100');
  await expect(payment.getByText(exactTender ? '找零：$0 元' : '找零：$38.53 元')).toBeVisible();
  await expect(confirm).toBeEnabled();
  if (exactTender) {
    // Check the active confirmation button, where a scan suffix could trigger a native click.
    await confirm.focus();
    await page.keyboard.type('  ' + p.sku);
    await page.keyboard.press('Enter');
    await expect(confirm).toBeFocused();
    await expect(payment).toBeVisible();
    expect(posts).toBe(0);
    await page.keyboard.press('Enter');
    await expect(page.getByText('金額或折扣無法精確入帳，購物車已保留。請調整折扣或付款金額後再送出。')).toBeVisible();
    await expect(page.getByTestId('cart-total')).toHaveText('$3.3');
    await expect(page.getByRole('dialog', { name: '結帳完成' })).toHaveCount(0);
    await expect(page.getByTestId('checkout-recovery')).toHaveCount(0);
    expect(prints).toBe(0);
    expect(await hardwareEffects()).toEqual({ print: 0, drawer: 0 });
    await page.getByTestId('cart-checkout-button').click();
    await tendered.fill('3.30');
  }
  await confirm.click();
  if (exactTender) {
    await expect.poll(() => posts).toBe(2);
    expect(new Set(commands).size).toBe(2);
  }
  if (recovery) {
    await expect.poll(() => posts).toBe(1);
    await expect(page.getByTestId('checkout-recovery')).toContainText('尚未確認結帳結果');
    await page.reload();
    await expect(page.getByTestId('shift-open-button')).toBeVisible();
    await page.getByRole('button', { name: '查詢原訂單', exact: true }).click();
  }
  const dialog = page.getByRole('dialog', { name: '結帳完成' });
  await expect(dialog).toBeFocused();
  await expect(dialog.getByText('$' + receipt.totalAmount + ' 元', { exact: true })).toBeVisible();
  await expect(dialog.getByText(receipt.orderNumber)).toBeVisible();
  await page.keyboard.type(p.sku);
  await page.keyboard.press('Enter');
  await page.keyboard.press('F7');
  // Check the page backstop even if the originating control has lost focus.
  expect(await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F4', bubbles: true, cancelable: true })))).toBe(false);
  await expect(dialog).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  const next = dialog.getByTestId('receipt-next-button'), print = dialog.getByRole('button', { name: '列印收據' });
  await page.keyboard.press('Shift+Tab'); await expect(next).toBeFocused();
  await page.keyboard.press('Tab'); await expect(print).toBeFocused();
  // A physical keyboard-like burst should be swallowed even when Print
  // already owns focus, not just while the receipt summary is focused.
  for (const code of [p.sku, 'A B', '  ' + p.sku]) {
    await page.keyboard.type(code);
    await page.keyboard.press('Enter');
    await expect(print).toBeFocused();
    expect(prints).toBe(0);
    expect(await hardwareEffects()).toEqual({ print: 0, drawer: 0 });
    expect(posts).toBe(successfulPostCount);
  }
  await page.keyboard.type('471');
  await page.keyboard.press('Control+BracketRight');
  await page.keyboard.type('23');
  await page.keyboard.press('Enter');
  // It is necessary to wait beyond the scanner quiet window to assert absence
  // of a late Space activation. There is no timer on the normal Enter path.
  const afterQuietWindow = () => page.waitForTimeout(350);
  const expectEffects = async (count: number) => {
    expect(prints).toBe(count);
    expect(await hardwareEffects()).toEqual({ print: count, drawer: count });
    expect(posts).toBe(successfulPostCount);
  };
  await afterQuietWindow();
  await expectEffects(0);
  await expect(print).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await expect(next).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(print).toBeFocused();
  await afterQuietWindow();
  await expectEffects(0);
  await page.keyboard.press('Space');
  // Exercise both page lifecycle signals; they cancel even when the short
  // event sequence lets the same Print button regain focus.
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await afterQuietWindow();
  await expectEffects(0);
  await page.keyboard.press('Space');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await afterQuietWindow();
  await expectEffects(0);

  await page.keyboard.down('Space');
  await afterQuietWindow();
  await expectEffects(0); // Holding a key is not a completed action.
  await page.keyboard.up('Space');
  await expect.poll(hardwareEffects).toEqual({ print: 1, drawer: 1 });
  await expectEffects(1);

  await print.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter'); // immediately claims the action instead of double printing
  await expect.poll(hardwareEffects).toEqual({ print: 2, drawer: 2 });
  await afterQuietWindow();
  await expectEffects(2);

  await print.focus();
  await page.keyboard.press('Space');
  await print.click(); // pointer input also cancels the pending Space
  await expect.poll(hardwareEffects).toEqual({ print: 3, drawer: 3 });
  await afterQuietWindow();
  await expectEffects(3);

  await print.focus();
  await page.keyboard.press('Tab'); await expect(next).toBeFocused();
  await page.keyboard.type('  ' + p.sku);
  await page.keyboard.press('Enter');
  await expect(next).toBeFocused();
  await expect(dialog).toBeVisible();
  await afterQuietWindow();
  await expectEffects(3);
  await page.keyboard.press('Space');
  await page.keyboard.press(recovery ? 'Escape' : 'Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId(recovery ? 'shift-opening-cash-input' : 'product-search-input')).toBeFocused();
  if (!recovery) await expect(page.getByTestId('cart-checkout-button')).toBeDisabled();
  await afterQuietWindow();
  await expectEffects(3);
  expect(unexpectedWrites).toEqual([]);
});
