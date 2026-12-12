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

export async function verifyPostedMargin(api, email, password, revoke, rename, compareWorkbook, verifyMissingLines) {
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
    const exportButton = button('匯出本頁 Excel');
    async function focusedTarget() {
      await exportButton.focus();
      await exportButton.scrollIntoViewIfNeeded();
      await expect(exportButton).toBeFocused();
      const rect = await exportButton.evaluate(async el => {
        await new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
        const box = el.getBoundingClientRect();
        const { document:doc,innerWidth,innerHeight } = globalThis;
        return { width:box.width,height:box.height, inside:box.left>=0 && box.top>=0 && box.right<=innerWidth+1 &&
          box.bottom<=innerHeight+1, hit:el.contains(doc.elementFromPoint(box.x+box.width/2,box.y+box.height/2)),
          client:innerWidth, scroll:doc.documentElement.scrollWidth, font:globalThis.getComputedStyle(el).fontSize };
      });
      assert(rect.inside && rect.hit && rect.width>=44 && rect.height>=44 && rect.scroll<=rect.client+1,JSON.stringify(rect));
      return rect;
    }
    const downloads = [];
    page.on('download', file => downloads.push(file.suggestedFilename()));
    const isRequest = response => new URL(response.url()).pathname === '/api/v1/admin/reports/posted-margin';
    const read = sort => page.waitForResponse(response => isRequest(response)
      && new URL(response.url()).searchParams.get('sort') === sort
      && !response.request().headers()['x-posted-page'] && response.status() === 200);
    const exported = status => page.waitForResponse(response => isRequest(response)
      && !!response.request().headers()['x-posted-page'] && response.status() === status);
    async function checkDownload(observation) {
      const data = (await observation.json()).data;
      await exportButton.focus();
      await expect(exportButton).toBeFocused();
      const [file, response] = await Promise.all([
        page.waitForEvent('download'), exported(200), page.keyboard.press('Enter'),
      ]);
      assert.equal(new URL(response.url()).search, new URL(observation.url()).search);
      assert.equal(response.request().headers()['x-posted-page'], data.pageFingerprint);
      assert.equal(response.headers()['x-posted-page'],data.pageFingerprint);
      const name = 'posted-margin-' + data.period + '-' + data.sort + '-p' + data.page;
      assert.equal(file.suggestedFilename(),name + '.xlsx');
      const path = join(out,name + '.xlsx');
      await file.saveAs(path);
      const bytes = await readFile(path);
      await compareWorkbook(bytes,data);
      await writeFile(join(out,name + '.json'),JSON.stringify(data,null,2)+'\n',{flag:'wx'});
      report.artifacts.push({name:name+'.xlsx',sha256:createHash('sha256').update(bytes).digest('hex')});
      report.checks.push('matched JSON and XLSX ' + data.period + ' ' + data.sort);
    }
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
    await expect(reportBody).toContainText('合成財務核對（PRIMARY）');
    await expect(reportBody).toContainText('全店合計，跨頁勿重複加總');
    await capture('missing-sources');
    // One synthetic label changes after the displayed read. No transaction,
    // grant or cost is fabricated to force a different workbook.
    await rename();
    await Promise.all([exported(409),exportButton.click()]);
    await expect(reportBody).toContainText('報表已變動，未匯出');
    assert.deepEqual(downloads,[]);
    await capture('changed-page');
    const [currentRead] = await Promise.all([read('margin'), button('更新核對').click()]);
    await expect(reportBody).toContainText('合成歷史成本商品（改名）');
    await checkDownload(currentRead);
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
    const [leap] = await Promise.all([read('inactive'), page.getByLabel('商品排序').selectOption('inactive')]);
    await expect(firstProduct).toContainText('IDLE');
    await checkDownload(leap);
    const byDay = page.locator('.posted-margin summary').filter({hasText:'查看逐日核對'});
    await byDay.focus();
    await page.keyboard.press('Enter');
    const days = page.getByRole('region',{name:/逐日收付款/});
    await expect(days).toContainText('2024-02-29');
    await expect(days).toContainText('尚未關帳');
    await days.focus();
    await expect(days).toBeFocused();
    await capture('daily-ledger');
    await byDay.click();
    const disclosures = page.locator('.posted-margin summary').filter({hasText:'核對口徑與資料限制'});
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
        const table = globalThis.document.querySelector('.posted-margin [aria-label^="商品毛利、退款"]');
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
      const target = await focusedTarget();
      report.results.push({ width,height,...geom, target });
      if (width === 320 || width === 390) {
        const large = await page.addStyleTag({content:'.posted-margin :is(button,summary,p,span,th,td) {font-size:32px !important;}'});
        const enlarged = await focusedTarget();
        assert.equal(enlarged.font,'32px');
        report.checks.push({width,cssTextStress:enlarged});
        await capture('export-large-text-'+width);
        await large.evaluate(el=>el.remove());
      }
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
    await page.getByLabel('核對月份').fill('2023-12');
    await expect(reportBody).toContainText('沒有可列出的商品明細');
    await expect(reportBody).toContainText('收款 13.0001');
    await expect(grid).toHaveCount(0);
    await expect(exportButton).toHaveCount(0);
    await byDay.click();
    await expect(days).toContainText('2023-12-31');
    await capture('tender-no-items');
    await verifyMissingLines();
    const [mixed] = await Promise.all([read('revenue'),page.getByLabel('核對月份').fill('2024-02')]);
    await expect(reportBody).toContainText('收款 33.0001');
    await expect(reportBody).toContainText('整月未售資金 待核對');
    const idle = grid.getByRole('row',{name:/IDLE/}).getByRole('cell');
    const turn = grid.getByRole('row',{name:/TURN/}).getByRole('cell');
    await expect(idle.nth(7)).toHaveText('50');
    await expect(idle.last()).toHaveText('待核對');
    await expect(turn.nth(5)).toHaveText('12');
    await expect(turn.last()).toHaveText('0');
    await checkDownload(mixed);
    await idle.last().scrollIntoViewIfNeeded();
    await expect(idle.last()).toBeInViewport({ratio:1});
    await capture('tender-with-unassigned-sale');
    report.checks.push('unassigned sale with TURN and IDLE, genuine zero versus unknown');
    const [march] = await Promise.all([read('revenue'),page.getByLabel('核對月份').fill('2024-03')]);
    await expect(reportBody).toContainText('毛利試算-6');
    await expect(reportBody).toContainText('現金淨額 -10');
    await expect(reportBody).toContainText('實物退回沖銷 4');
    await checkDownload(march);
    await revoke();
    await exportButton.focus();
    await Promise.all([exported(403),page.keyboard.press('Enter')]);
    await expect(button('更新核對')).toBeFocused();
    await expect(reportBody.getByRole('alert')).toContainText('存取被拒絕');
    await expect(grid).toHaveCount(0);
    await expect(exportButton).toHaveCount(0);
    await expect(reportBody).not.toContainText('毛利試算-6');
    assert.equal(downloads.length,4);
    await Promise.all([page.waitForResponse(r=>isRequest(r)&&r.status()===403),button('更新核對').click()]);
    await expect(reportBody.getByRole('alert')).toContainText('存取被拒絕');
    await expect(grid).toHaveCount(0);
    await capture('revoked-access');
    report.checks.push('keyboard horizontal scroll','sales ranking','tender without items',
      'refund and physical return at month boundary','changed page and revoked grant block download',
      'denied reread after denied export');
    assert.deepEqual(errors,[]);
    await writeFile(join(out,'browser.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    console.log('POSTED_BROWSER_PASS', browser.version(), report.results.map(r=>r.width).join(','));
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}
