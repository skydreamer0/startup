import assert from 'node:assert/strict';
import console from 'node:console';
import { URL } from 'node:url';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { chromium, expect } = createRequire(new URL('../../pos-ui/package.json', import.meta.url))('@playwright/test');
const waitForPaint = page => page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve()))));
const button = (page, name) => page.getByRole('button', { name, exact: true });
const workspace = '/inventory/operations/workspace';

// Native browser zoom changes the relationship between page coordinates and
// the compositor surface. Capture the actual viewport without a CSS clip.
async function capture(page, path) {
  await waitForPaint(page);
  const cdp = await page.context().newCDPSession(page);
  try {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    const png = Buffer.from(result.data, 'base64');
    assert.ok(png.length > 16000, 'Missing browser pixels at ' + path);
    await writeFile(path, png, { flag: 'wx' });
  } finally {
    await cdp.detach();
  }
}

async function exercise(page, origin, seed, evidence, zoom) {
  const errors = [], writes = [];
  page.setDefaultTimeout(6000);
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/api/') && req.method() !== 'GET' && !path.endsWith('/auth/login')) writes.push(path);
  });
  await page.goto(origin + '/login');
  await page.locator('#login-email').fill(seed.actor.email);
  await page.locator('#login-password').fill(seed.actor.password);
  await page.locator('button[type=submit]').click();
  await page.waitForURL(url => url.pathname !== '/login');
  await page.goto(origin + '/inventory/operations');
  const product = page.getByLabel('商品', { exact: true });
  await product.selectOption(seed.productId);
  const rows = page.getByRole('region', { name: '庫存查詢明細' });
  const notice = page.getByRole('status', { name: '本次庫存查詢' });
  const refresh = button(page, '更新庫存資料');
  await expect(notice).toContainText('台北時間');
  await expect(notice).not.toContainText('尚有其他資料');
  for (const value of [seed.lot, '2099-01-01', 'A01 · 合成藥櫃', '已放行', '隔離', '10.0001', '0.2000'])
    await expect(rows).toContainText(value);
  await expect(page.locator('body')).not.toContainText('SYNTHETIC-NEVER-PUBLISH');
  await page.getByLabel('篩選原訂單 ID').focus();
  await page.keyboard.press('Tab');
  await expect(button(page, '查詢出庫明細')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(refresh).toBeFocused();
  if (zoom === 1) {
    await waitForPaint(page);
    await capture(page, join(evidence, 'filters-1366.png'));
  }
  for (const width of zoom === 2 ? [1366] : [1366, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width === 390 ? 420 : 820 });
    await refresh.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await waitForPaint(page);
    const geometry = await page.evaluate(() => {
      const doc = globalThis.document;
      const active = doc.activeElement.getBoundingClientRect();
      const panels = Array.from(doc.querySelectorAll('.stock-operations,.stock-window'));
      const controls = panels.flatMap(root => Array.from(root.querySelectorAll('button,input,select'))).filter(e => e.getClientRects().length);
      return {
        layout: globalThis.innerWidth, scroll: doc.documentElement.scrollWidth,
        overflow: Math.max(...panels.map(root => root.scrollWidth - root.clientWidth)),
        minControl: Math.min(...controls.map(c => Math.min(c.getBoundingClientRect().height, c.getBoundingClientRect().width))),
        focused: active.top >= 4 && active.bottom <= globalThis.innerHeight - 4 && active.left >= 4 && active.right <= globalThis.innerWidth - 4,
      };
    });
    assert.ok(Math.abs(geometry.layout - width / zoom) < 2 && geometry.scroll <= geometry.layout + 1 &&
      geometry.overflow <= 1 && geometry.minControl >= 44 && geometry.focused, JSON.stringify(geometry));
    if (width === 320 || width === 1366) {
      await rows.evaluate(el => el.scrollIntoView({ block: 'start' }));
      await waitForPaint(page);
      await capture(page, join(evidence, 'balances-' + width + '-' + zoom + '.png'));
    }
    console.log('PASS geometry', width, zoom * 100, JSON.stringify(geometry));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('篩選原訂單 ID').fill(seed.orderId);
  await button(page, '查詢出庫明細').tap();
  await expect(notice).toContainText('訂單篩選只限');
  await button(page, '清除訂單篩選').tap();
  await expect(rows).toContainText('2099-01-01');
  await expect(notice).not.toContainText('訂單篩選只限');
  await product.selectOption(seed.large);
  await expect(notice).toContainText('訂購行、庫位餘額尚有其他資料');
  await expect(notice).toContainText('勿重複收貨');
  await expect(rows.locator('tbody tr')).toHaveCount(200);
  await expect(rows).not.toContainText(seed.lot);
  if (zoom === 1) {
    await notice.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await capture(page, join(evidence, 'limited-390.png'));
    await seed.changeRead(false);
    const denied = page.waitForResponse(r => r.url().includes(workspace));
    await refresh.tap();
    assert.equal((await denied).status(), 403);
    await expect(page.getByText(/讀取遭拒/)).toBeVisible();
    await expect(rows).toHaveCount(0);
    await expect(page.getByLabel('作業', { exact: true })).toHaveCount(0);
    await seed.changeRead(true);
    await button(page, '重新查詢').tap();
    await expect(rows.locator('tbody tr')).toHaveCount(200);
    console.log('PASS live read revocation, old rows and form removed, explicit touch retry');
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(origin + seed.draft);
  await expect(page.getByText('這一草稿行已過帳。')).toBeVisible();
  await expect(button(page, '核准到貨分配')).toBeDisabled();
  await expect(notice).toContainText('台北時間');
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
  console.log('PASS filter and reset, truncated window, previous rd1 revision blocks duplicate posting, no write', zoom);
}

export async function browserChecks({ seed, origin, chrome, evidence }) {
  for (const zoom of [1, 2]) {
    const profile = await mkdtemp(join(tmpdir(), 'workspace-contract-'));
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
