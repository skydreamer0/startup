import { expect, test } from '@playwright/test';

// jsdom does not implement the browser's native number-stepper wheel action.
test.use({ viewport: { width: 768, height: 375 }, serviceWorkers: 'block' });

for (const kind of ['cash', 'split']) {
  test(kind + ': wheel scrolls the dialog without changing the focused tender', async ({ page, baseURL }) => {
    if (!baseURL || !['localhost', '127.0.0.1'].includes(new URL(baseURL).hostname)) throw Error('Loopback POS only');
    const staff = { id: 'synthetic-cashier', fullName: '合成收銀員' };
    const product = { id: '11111111-1111-4111-8111-111111111111', name: '合成商品', sku: 'TEST', retailPrice: 100, stockQuantity: 5 };
    const reads: Record<string, unknown> = {
      'checkout-context': { tenantId: 'synthetic-tenant', userId: staff.id },
      'shift/active': { id: '22222222-2222-4222-8222-222222222222', status: 'OPEN', openedAt: '2026-10-06T00:00:00Z', staff },
      products: [product], staff: [staff], categories: [], recommendations: [], 'reorder-forecast': [], 'orders/today': [],
    };
    const unexpected: string[] = [];
    await page.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== new URL(baseURL).origin) return route.abort();
      if (request.method() === 'GET' && !url.pathname.startsWith('/api/')) return route.continue();
      const api = url.pathname.replace(/^\/api\/v1\/admin\/pos\//, '');
      const data = request.method() === 'GET' ? reads[api]
        : request.method() === 'POST' && api === 'staff-login' ? { user: staff, accessToken: 'synthetic-only' } : undefined;
      if (data === undefined) { unexpected.push(request.method() + ' ' + api); return route.abort(); }
      return route.fulfill({ json: { success: true, data } });
    });
    await page.goto('./');
    await page.getByTestId('login-employee-code-input').fill('SYNTHETIC');
    await page.getByTestId('login-submit-button').click();
    await page.getByTestId('product-card-' + product.id).click();
    const split = kind === 'split';
    await (split ? page.getByTitle('拆單付款') : page.getByTestId('cart-checkout-button')).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('spinbutton').fill(split ? '40' : '125');
    if (split) await dialog.getByRole('button', { name: /加入第二付款方式/ }).click();
    const amount = dialog.getByRole('spinbutton').last();
    await expect(amount).toBeFocused();
    await amount.hover();
    const state = () => amount.evaluate((input: HTMLInputElement) => {
      for (let p = input.parentElement; p; p = p.parentElement) {
        if (getComputedStyle(p).overflowY === 'auto' && p.scrollHeight > p.clientHeight)
          return { value: input.value, top: p.scrollTop, max: p.scrollHeight - p.clientHeight };
      }
      throw Error('Expected a scrollable payment pane');
    });
    const before = await state();
    expect(before.value).toBe(split ? '60' : '125');
    await page.mouse.wheel(0, before.top > before.max / 2 ? -100 : 100);
    await expect.poll(state).not.toEqual(before);
    const after = await state();
    expect(after.value).toBe(before.value);
    expect(after.top).not.toBe(before.top);
    await expect(amount).toBeFocused();
    await expect(dialog.getByRole('button', { name: '確認付款' })).toBeEnabled();
    await amount.press('ArrowUp');
    await expect(amount).toHaveValue(before.value + '.0001');
    await amount.press('ArrowDown');
    await expect(amount).toHaveValue(before.value);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toHaveCount(0);
    expect(unexpected).toEqual([]);
  });
}
