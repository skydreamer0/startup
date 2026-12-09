// Optional fixture-only real Chrome check; the caller supplies the installed browser.
// Serve built Admin and the same restricted Express app on a random loopback port.
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile, lstat } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import express from 'express';
const posRequire = createRequire(new URL('../../pos-ui/package.json',import.meta.url));
export async function checkReportBrowser(app, email, password, executablePath) {
  const {chromium}=posRequire('@playwright/test');
  const site=express(), dist=resolve('../admin-ui/dist');
  site.use('/api',(rq,rs)=>{rq.url='/api'+rq.url;app(rq,rs);});
  // The fixture's fixed SPA entry is read once before listen, never by a request.
  const entryFile=resolve(dist,'index.html'), entryInfo=await lstat(entryFile);
  assert.ok(entryInfo.isFile() && entryInfo.size <= 256*1024, 'Expected a bounded built Admin entry');
  const entry=await readFile(entryFile,'utf8');
  site.get(['/','/login','/dashboard','/reports/margin','/reports/sales-ranking','/reports/cashflow'],(_req,res)=>res.type('html').send(entry));
  site.use(express.static(dist,{index:false}));
  const server=site.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  let browser;
  try {
    browser=await chromium.launch({executablePath,headless:true});
    const ctx=await browser.newContext({timezoneId:'America/Los_Angeles'});
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
    const page=await ctx.newPage();page.setDefaultTimeout(7000);
    await page.goto(origin+'/login');
    await page.locator('#login-email').fill(email);await page.locator('#login-password').fill(password);
    await page.locator('#login-submit').click();
    await page.waitForFunction(()=>!!localStorage.getItem('accessToken'));
    // Keep scheduler/timers alive; only the browser wall clock is fixed.
    await page.clock.setFixedTime(new Date('2024-02-29T16:00:00Z'));
    const observations=[];
    for (const route of ['margin','sales-ranking','cashflow']) {
      const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/admin/reports/'+route);
      await page.goto(origin+'/reports/'+route);
      const r=await response;assert.equal(r.status(),200);
      const month=new URL(r.url()).searchParams.get('period'), body=(await r.json()).data;
      const selected=await page.locator('input[type=month]').first().inputValue();
      const actual=route==='margin'?body.summary.totalRevenue:route==='sales-ranking'?body.topProducts[0].quantity:body.operatingInflows;
      observations.push({route,month,selected,actual,pass:month==='2024-03'&&selected===month&&actual===96});
    }
    return {chrome:browser.version(),browserZone:'America/Los_Angeles',observations,passed:observations.every(x=>x.pass)};
  } finally {try{await browser?.close();}finally{await new Promise(resolve=>server.close(resolve));}}
}
