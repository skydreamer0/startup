// Called only from the opt-in workbench runner on its own synthetic database.
import assert from 'node:assert/strict';
import { join } from 'node:path';

export const previewSetting = 'PHARMACY_REPLENISHMENT_PREVIEW';
export function selectPreview(storeId, enabled) {
  process.env[previewSetting] = JSON.stringify({ storeId, enabled, configVersion: 1, config: {} });
}

export async function checkReplenishment({ page, origin, expect, seed, owner, evidence, zoom }) {
  const url = origin + '/inventory?view=workbench';
  const endpoint = '/api/v1/admin/extensions/replenishment-preview';
  const snapshot = '/api/v1/admin/inventory/operations/overview';
  const loaded = page.waitForResponse(res => new URL(res.url()).pathname === snapshot && res.ok());
  await page.goto(url);
  const { data } = await (await loaded).json();
  const row = data.items.find(item => item.id === seed.productId);
  assert.equal(data.storeId, seed.tenantId);
  assert.deepEqual([row.bookQuantity, row.sellableQuantity, row.reservedQuantity, row.quarantineQuantity,
    row.nearExpiryQuantity, row.safetyStock, data.summary.reorder], [100, 50, 30, 20, 100, null, null]);
  const product = name => page.locator('.iw-table').getByRole('button', { name });
  const toggle = page.getByRole('button', { name: '補貨試算' });
  const panel = page.getByRole('region', { name: '補貨試算' });
  const input = panel.getByRole('textbox', { name: '本次目標可售量（顆）' });
  const submit = panel.getByRole('button', { name: '試算缺口' });
  const mixed = product(/A 綜合庫存藥品/);
  await expect(page.getByRole('button', { name: '待補貨 未確認' })).toBeDisabled();
  await expect(mixed).toBeVisible();
  await expect(toggle).toHaveCount(0);
  await page.getByRole('button', { name: '效期助理' }).tap();
  await expect(page.getByRole('region', { name: '效期助理' })).toContainText('本店未啟用');
  await mixed.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  const calls = [];
  const track = req => {
    const { pathname, search } = new URL(req.url());
    if (pathname.startsWith('/api/')) calls.push({ method: req.method(), pathname, search, body: !!req.postData() });
  };
  const storage = () => page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  const originalStorage = await storage();
  const selectedUrl = page.url();
  page.on('request', track);
  selectPreview(seed.tenantId, true);
  await toggle.press('Enter');
  await expect(input).toHaveValue('');
  await expect(panel).not.toContainText('777');
  await expect(panel).toContainText('查詢時可售 50 顆');
  await expect(panel).toContainText('保留 30 顆，隔離 20 顆');
  await expect(panel).toContainText('30 天內到期 100 顆');
  await expect(panel.locator('time')).toHaveAttribute('datetime', data.observedAt);
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await input.fill('-1');
  await expect(submit).toBeDisabled();
  await expect(panel.getByRole('alert')).toBeVisible();
  await input.fill('60');
  await input.press('Enter');
  await expect(panel).toContainText('可售缺口 10 顆');
  for (const width of zoom === 1 ? [1440, 1366, 1180, 1024, 768, 390, 320] : [1366]) {
    await page.setViewportSize({ width, height: 850 });
    await input.tap();
    await input.fill('45');
    await expect(panel).not.toContainText('可售缺口');
    await submit.tap();
    await expect(panel).toContainText('可售缺口 0 顆');
    await input.fill('60');
    await submit.tap();
    await expect(panel).toContainText('可售缺口 10 顆');
    await toggle.evaluate(node => node.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await panel.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const geometry = await panel.evaluate(node => {
      const controls = [...node.parentElement.querySelectorAll('input,button')];
      const rects = controls.map(el => el.getBoundingClientRect());
      return {
        viewport: innerWidth, document: document.documentElement.scrollWidth, overflow: node.scrollWidth - node.clientWidth,
        minHeight: Math.min(...rects.map(r => r.height)), minWidth: Math.min(...rects.map(r => r.width)),
        reachable: controls.every((el, i) => {
          const r = rects[i];
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }),
      };
    });
    console.log('TRIAL VIEW', { width, zoom, ...geometry });
    assert.ok(Math.abs(geometry.viewport - width / zoom) <= 2 && geometry.document <= geometry.viewport + 1);
    assert.ok(geometry.overflow <= 1 && geometry.minHeight >= 43.9 && geometry.minWidth >= 43.9 && geometry.reachable);
    if (zoom > 1) {
      await page.setViewportSize({ width, height: 3600 });
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    } else {
      await page.locator('.iw-detail').evaluate(node => node.scrollIntoView({ block: 'start', behavior: 'instant' }));
    }
    await page.screenshot({ path: join(evidence, 'trial-' + width + '-' + zoom + 'x.png'), animations: 'disabled' });
    if (zoom > 1) await page.setViewportSize({ width, height: 850 });
  }
  page.off('request', track);
  assert.ok(calls.length >= 4 && calls.every(c => c.method === 'GET' && c.pathname === endpoint && !c.search && !c.body));
  assert.equal(page.url(), selectedUrl);
  assert.ok(await storage() === originalStorage, 'Trial must not persist any input');
  console.log('PASS 100 book, 50 sellable, 30 reserved, 20 quarantined, 100 near expiry, 60 target gives 10 units');
  console.log('PASS only empty descriptor GETs in trial, unchanged URL and storage', calls.length, url);

  selectPreview(seed.tenantId, false);
  await submit.tap();
  await expect(panel).toContainText('本店未啟用');
  await expect(input).toHaveCount(0);
  await expect(panel).not.toContainText('可售缺口');
  await expect(toggle).toBeFocused();
  selectPreview(seed.tenantId, true);
  await toggle.press('Enter');
  await toggle.press('Enter');
  await expect(input).toHaveValue('');
  await input.fill('60');
  await submit.tap();
  await expect(panel).toContainText('可售缺口 10 顆');
  process.env[previewSetting] = JSON.stringify({ storeId: seed.tenantId, enabled: true, configVersion: 1, config: { target: 777 } });
  await input.press('Enter');
  await expect(panel.getByRole('alert')).toContainText('無法開啟');
  await expect(panel).not.toContainText('可售缺口');
  await expect(toggle).toBeFocused();
  selectPreview(seed.tenantId, true);
  await panel.getByRole('button', { name: '重試' }).press('Enter');
  await expect(input).toHaveValue('');
  console.log('PASS invalid target policy suppresses prior result, keyboard focus returns and retry starts empty');
  await input.press('Escape');
  await expect(toggle).toBeFocused();
  await toggle.press('Escape');
  await expect(mixed).toBeFocused();

  for (const current of [/H 未知單位/, /F 帳差/, /D 待核對未知餘額/]) {
    await product(current).tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.tap();
    await expect(panel).toContainText('暫時無法試算');
    await expect(input).toHaveCount(0);
  }
  await product(/C 已知零庫存/).tap();
  await toggle.tap();
  await input.fill('60');
  await submit.tap();
  await expect(panel).toContainText('可售缺口 60 顆');
  await mixed.tap();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.tap();
  await expect(input).toHaveValue('');
  await input.fill('60');
  await submit.tap();
  await expect(panel).toContainText('可售缺口 10 顆');

  const where = { tenantId: seed.tenantId, storeId: seed.tenantId, userId: seed.actorId };
  assert.equal((await owner.storeMembership.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: new Date() } })).count, 1);
  try {
    const denied = page.waitForResponse(res => new URL(res.url()).pathname === endpoint && res.status() === 403);
    await submit.tap();
    await denied;
    await expect(page.locator('.iw-notice')).toContainText('權限不足');
    await expect(toggle).toHaveCount(0);
    await expect(page.locator('.iw')).not.toContainText('可售缺口');
    await expect(mixed).toHaveCount(0);
  } finally {
    await owner.storeMembership.updateMany({ where, data: { revokedAt: null } });
  }
  await page.getByRole('button', { name: '重新確認權限' }).tap();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  console.log('PASS keyboard return, disable and re-enable, unknowns, confirmed zero, product switch, revoked and restored membership');
}
