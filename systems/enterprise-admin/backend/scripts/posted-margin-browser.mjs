// Optional browser leg of the isolated PostgreSQL fixture. The UI and API
// share a random loopback port. No persistent profile, remote assets or device.
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { URL } from 'node:url';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
const { chromium, expect } = createRequire(new URL('../../pos-ui/package.json',import.meta.url))('@playwright/test');

export async function verifyPostedMargin(api, email, password, revoke) {
  assert.match(email, /@fixture\.invalid$/);
  const out = process.env.POSTED_EVIDENCE;
  assert(out && isAbsolute(out), 'Use an unused absolute evidence directory');
  await mkdir(out,{ mode: 0o700 });
  const dist = resolve('../admin-ui/dist');
  const web = express();
  web.use('/api',(req,res) => { req.url = '/api' + req.url; api(req,res); });
  web.use(rateLimit({ windowMs:10_000, limit:240, standardHeaders:'draft-8', legacyHeaders:false }));
  web.use(express.static(dist));
  web.get(/.*/u, (_req,res) => res.sendFile('index.html',{root:dist}));
  const server = web.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.POSTED_BROWSER, headless: true,
      args: ['--disable-background-networking','--disable-component-update'] });
    const ctx = await browser.newContext({ timezoneId: 'America/Los_Angeles', serviceWorkers: 'block',
      viewport: { width:1440, height:900 } });
    await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    page.setDefaultTimeout(7000);
    const report = {
      version: execFileSync('git',['rev-parse','HEAD'], { encoding: 'utf8' }).trim(), browser: browser.version(),
      synthetic: true, results: [], checks: [], artifacts: [], notRun: ['physical devices','Safari','Windows'],
    };
    async function capture(name) {
      const path = join(out,name + '.png');
      await page.screenshot({ path, animations:'disabled' });
      report.artifacts.push({name,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});
    }
    const loginPage = await page.goto(origin+'/login');
    assert.equal(loginPage?.status(),200);
    assert.deepEqual(errors,[]);
    await page.locator('#login-email').fill(email);
    await page.locator('#login-password').fill(password);
    await page.locator('#login-submit').click();
    await page.waitForFunction(() => Boolean(globalThis.localStorage.getItem('accessToken')));
    const button = name => page.getByRole('button',{ name, exact:true });
    const grid = page.getByRole('region',{ name:/商品毛利、退款/ });
    const heading = page.getByRole('heading',{ name:'已過帳毛利與庫存' });
    const firstProduct = grid.locator('tbody tr').first().locator('th');
    const reportBody = page.locator('.posted-margin');
    await page.goto(origin+'/reports/margin');
    const switcher = button('核對已過帳毛利與庫存');
    await switcher.focus();
    await page.keyboard.press('Enter');
    await expect(heading).toBeVisible();
    await expect(reportBody.getByRole('alert')).toContainText('缺少可確認的成本或金額');
    await expect(reportBody.getByRole('alert')).toContainText('1 筆待處理訂單已出庫，尚無收款紀錄');
    await expect(reportBody.getByRole('alert')).toContainText('到「訂單」篩選 Pending');
    await expect(page.locator('a[href^="/orders"]')).toHaveCount(0);
    await expect(grid).toContainText('待核對');
    await expect(reportBody).toContainText('舊資料');
    await expect(reportBody).not.toContainText('FOREIGN_PRODUCT');
    await capture('missing-sources');
    await page.setViewportSize({width:320,height:850});
    await reportBody.getByRole('alert').scrollIntoViewIfNeeded();
    await expect(reportBody.getByRole('alert')).toBeInViewport({ratio:1});
    assert(await reportBody.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await capture('pending-320');
    report.checks.push('pending order count without an order grant or link','320 px order guidance');
    await page.setViewportSize({width:1440,height:900});
    await page.getByLabel('核對月份').fill('2024-02');
    await expect(firstProduct).toContainText('TURN');
    await expect(reportBody).toContainText('月周轉 0.093 次');
    await expect(reportBody).toContainText('整月未售資金 50');
    await expect(reportBody).toContainText('期末庫存占用資金82');
    await expect(reportBody).toContainText('毛利試算12');
    await expect(reportBody.getByRole('alert')).toHaveCount(0);
    await page.getByLabel('商品排序').selectOption('inactive');
    await expect(firstProduct).toContainText('IDLE');
    const disclosures = page.locator('.posted-margin summary');
    await disclosures.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText(/試算不作正式會計估價/)).toBeVisible();
    await page.keyboard.press('Enter');
    report.checks.push('keyboard mode switch','unknown costs','Taipei leap month','inactive sort','disclosures');
    for (const [width,height] of [[1440,900],[1024,768],[768,1024],[390,844],[320,850]]) {
      await page.setViewportSize({ width,height });
      await button('返回目前成本估算').focus();
      await button('返回目前成本估算').scrollIntoViewIfNeeded();
      await page.evaluate(async () => {
        await globalThis.document.fonts.ready;
        await new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
      });
      const geom = await page.evaluate(() => {
        const dims = ['.admin-reader-page','.posted-margin'].map(sel => {
          const el = globalThis.document.querySelector(sel);
          return { element:sel, width:el.clientWidth, scroll:el.scrollWidth };
        });
        const controls = [...globalThis.document.querySelectorAll('.posted-margin button, .posted-margin a, .posted-margin-switch, .posted-margin input, .posted-margin select, .posted-margin summary')];
        const table = globalThis.document.querySelector('.posted-margin .reader-table-scroll');
        return { root:globalThis.document.documentElement.scrollWidth,dims,
          minHeight:Math.min(...controls.map(el=>el.getBoundingClientRect().height)),
          table:table.clientWidth, tableScroll:table.scrollWidth };
      });
      await capture('report-'+width);
      assert(geom.root<=width+1 && geom.dims.every(x => x.scroll<=x.width+1),'overflow at '+width+': '+JSON.stringify(geom));
      assert(geom.minHeight>=43.9,'tap target too short at '+width+': '+geom.minHeight);
      if (width===1440) assert(geom.tableScroll<=geom.table+1,'desktop table unnecessarily clipped');
      await grid.focus();
      await grid.scrollIntoViewIfNeeded();
      await expect(grid).toBeFocused();
      await expect(grid).toBeInViewport({ratio:1});
      await page.keyboard.press('ArrowRight');
      if (geom.tableScroll>geom.table+1) {
        await expect.poll(() => grid.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
      }
      await grid.evaluate(el => { el.scrollLeft=0; });
      if (width===320 || width===390 || width===1440) await capture('table-'+width);
      report.results.push({ width,height,...geom });
    }
    await page.setViewportSize({ width: 1024, height:768 });
    await button('返回目前成本估算').click();
    await expect(page.getByRole('note')).toContainText('目前成本估算');
    await switcher.click();
    await page.getByRole('link',{name:'查看 IDLE 目前庫存'}).click();
    const current = page.getByRole('complementary',{name:'IDLE'});
    await expect(current).toContainText('可售');
    await expect(current).toContainText('保留');
    await expect(current).toContainText('效期');
    await expect(page.getByRole('searchbox')).toHaveValue('IDLE');
    await capture('current-stock');
    report.checks.push('live stock workbench from SKU');
    await page.goto(origin+'/reports/sales-ranking');
    await switcher.click();
    await expect(page.getByLabel('商品排序')).toHaveValue('revenue');
    await page.getByLabel('核對月份').fill('2024-03');
    await expect(reportBody).toContainText('毛利試算-10');
    await expect(reportBody).toContainText('現金淨額 -10');
    await revoke();
    await button('更新核對').click();
    await expect(reportBody.getByRole('alert')).toContainText('存取被拒絕');
    await expect(grid).toHaveCount(0);
    await capture('revoked-access');
    report.checks.push('keyboard horizontal scroll','sales ranking','refund-only month','revoked product grant');
    assert.deepEqual(errors,[]);
    await writeFile(join(out,'browser.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    console.log('POSTED_BROWSER_PASS', browser.version(), report.results.map(r=>r.width).join(','));
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}
