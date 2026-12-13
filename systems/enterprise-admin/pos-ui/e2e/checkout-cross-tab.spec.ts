import { test, expect } from '@playwright/test';

const scope = { tenantId: 'synthetic-tenant', userId: 'synthetic-cashier' };
const product = { id: '11111111-1111-4111-8111-111111111111', name: '合成恢復測試商品', sku: 'SYNTHETIC', retailPrice: 100, stockQuantity: 5 };
const shift = { id: '22222222-2222-4222-8222-222222222222', status: 'OPEN', openedAt: '2026-10-06T00:00:00Z', staff: { id: scope.userId, fullName: '合成收銀員' } };

test('two preloaded cashier tabs preserve the original unknown command', async ({ context, page }, testInfo) => {
  const baseURL = testInfo.project.use.baseURL;
  if (!baseURL) throw new Error('A dedicated loopback test server is required');
  const base = new URL(baseURL);
  if (base.hostname !== '127.0.0.1' && base.hostname !== 'localhost') throw new Error('Test server must be loopback');
  let postCount = 0;
  let release!: () => void;
  let posted!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { posted = resolve; });
  // Fail closed: the test may fetch only its own local app and synthetic API.
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base.origin && !url.pathname.startsWith('/api/')) return route.continue();
    return route.abort();
  });
  await context.route('**/api/v1/admin/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/pos/checkout')) { postCount++; posted(); await waiting; await route.abort('connectionreset'); return; }
    const data = path.endsWith('/pos/checkout-context') ? scope : path.endsWith('/pos/products') ? [product]
      : path.endsWith('/pos/staff') ? [{id:scope.userId, fullName:'合成收銀員'}] : path.endsWith('/pos/shift/active') ? shift : [];
    await route.fulfill({json:{success:true,data}});
  });
  await context.addInitScript(() => localStorage.setItem('pos_accessToken', 'synthetic-token'));
  const second = await context.newPage();
  for (const tab of [page,second]) {
    await tab.goto('/');
    await tab.getByTestId(`product-card-${product.id}`).click();
  }
  const openPayment = async (tab: typeof page) => {
    await tab.getByTestId('cart-checkout-button').click();
    await tab.getByTestId('payment-tendered-input').fill('100');
    await tab.getByTestId('payment-confirm-button').click();
  };
  await openPayment(page);
  await entered;
  const key = `pos-checkout-intent-v1:${scope.tenantId}:${scope.userId}`;
  const original = await page.evaluate(k => localStorage.getItem(k),key);
  expect(original).toBeTruthy();
  await openPayment(second);
  await expect(second.getByTestId('checkout-recovery')).toContainText('另一個分頁正在處理');
  expect(postCount).toBe(1);
  expect(await second.evaluate(k => localStorage.getItem(k),key)).toBe(original);
  release();
  await expect(page.getByTestId('checkout-recovery')).toContainText('尚未確認結帳結果');
  const unknown = await page.evaluate(k => localStorage.getItem(k),key);
  await second.getByTestId('payment-confirm-button').click();
  await expect(second.getByTestId('checkout-recovery')).toContainText('另一個分頁的結帳紀錄已變更');
  expect(postCount).toBe(1);
  expect(await second.evaluate(k => localStorage.getItem(k),key)).toBe(unknown);
  await second.reload();
  await expect(second.getByTestId('checkout-recovery')).toContainText(JSON.parse(unknown!).payload.commandId);
});
