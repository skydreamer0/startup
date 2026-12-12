// Existing product UI + real Express/PG. Only the recognizer is a test double.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { PrismaClient } from '@prisma/client';

export async function verifyOcrBrowser(
  db:PrismaClient, origin:string, token:string, draftId:string, assetId:string, recognize:()=>Promise<boolean>,
) {
  const {chromium}=createRequire(resolve('../pos-ui/package.json'))('@playwright/test');
  const browser=await chromium.launch({headless:true,executablePath:process.env.AR13_CHROME});
  try {
    const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
    await context.addInitScript((jwt:string)=>localStorage.setItem('accessToken',jwt),token);
    const page=await context.newPage();page.setDefaultTimeout(8_000);
    const endpoint=origin+'/api/v1/admin/receiving-drafts/'+draftId+'/history/1/originals/'+assetId+'/ocr';
    const writes:string[]=[];
    page.on('request',r=>{
      if(new URL(r.url()).pathname.startsWith('/api/')&&!['GET','HEAD','OPTIONS'].includes(r.method())) writes.push(r.method());
    });
    await page.goto(origin+'/receiving?draft='+draftId);
    const card=page.getByRole('region',{name:'這個版本的收貨原圖'});
    const panel=page.getByRole('region',{name:'離線 OCR 人工核對'});
    const queue=panel.getByRole('group',{name:'主機離線辨識'});
    async function reopen() {
      await card.getByRole('button',{name:'查詢已保存原圖'}).click();
      await card.getByRole('button',{name:'離線 OCR 核對'}).first().click();
      await queue.getByRole('button',{name:'查詢主機辨識進度'}).tap();
    }
    await reopen();
    await queue.getByText(/尚未排入/).waitFor();
    assert.deepEqual(writes,[]);
    const submit=queue.getByRole('button',{name:'送出離線辨識'});
    for(const width of [320,390,1024,1366]) {
      await page.setViewportSize({width,height:844});
      await submit.scrollIntoViewIfNeeded();
      const measurements=await queue.evaluate((root:HTMLElement)=>{
        const buttons=Array.from(root.querySelectorAll('button'),b=>b.getBoundingClientRect());
        const wide=Array.from(document.querySelectorAll('main *')).filter(e=>e.getBoundingClientRect().right>innerWidth+1)
          .map(e=>e.tagName+':'+e.className+':'+e.getAttribute('type')).slice(0,8);
        return {overflow:root.scrollWidth-root.clientWidth,bodyOverflow:document.documentElement.scrollWidth-innerWidth,wide,
          minHeight:Math.min(...buttons.map(b=>b.height)),overlap:buttons.some((b,i)=>buttons.slice(i+1).some(r=>
            b.left<r.right&&b.right>r.left&&b.top<r.bottom&&b.bottom>r.top))};
      });
      console.log('Browser synthetic OCR controls',width,JSON.stringify(measurements));
      assert.ok(measurements.overflow<=1 && measurements.bodyOverflow<=1 && measurements.minHeight>=44 && !measurements.overlap);
      if (process.env.AR13_BROWSER_EVIDENCE) await panel.screenshot({path:join(process.env.AR13_BROWSER_EVIDENCE,'queue-'+width+'.png')});
    }
    await page.setViewportSize({width:390,height:844});
    // The request really commits. Lose just its reply and force a manual GET.
    await page.route(endpoint,async route=>{
      assert.equal(route.request().method(),'POST');
      const response=await route.fetch();assert.equal(response.status(),200);
      await route.abort('failed');
    },{times:1});
    await submit.focus();await page.keyboard.press('Enter');
    await queue.getByRole('alert').waitFor();
    assert.equal(await submit.count(),0);
    await queue.getByRole('button',{name:'查詢主機辨識進度'}).tap();
    await queue.getByText(/已排隊/).waitFor();
    assert.deepEqual(writes,['POST']);
    await queue.getByRole('button',{name:'取消這次辨識'}).tap();
    await queue.getByText(/已取消/).waitFor();
    await queue.getByRole('button',{name:'重新排入辨識'}).click();
    await queue.getByText(/已排隊/).waitFor();
    assert.equal(await recognize(),true);
    await page.reload();await reopen();
    await queue.getByText(/建議已備妥/).waitFor();
    assert.equal(await panel.getByLabel('批號人工核對值').count(),0);
    await queue.getByRole('button',{name:'開啟建議並人工核對'}).tap();
    const lot=panel.getByLabel('批號人工核對值');
    await lot.waitFor();
    assert.equal(await lot.inputValue(),'');
    await panel.getByText(/已逐欄核對 0\/6/).waitFor();
    await panel.getByRole('button',{name:'看原圖位置：00I1-5S'}).tap();
    await panel.getByLabel('來源文字範圍').waitFor();
    await lot.fill('SYNTHETIC-MANUAL');
    assert.equal(await lot.inputValue(),'SYNTHETIC-MANUAL');
    assert.deepEqual(writes,['POST','DELETE','POST']);
    assert.equal((await db.receivingDraft.findUniqueOrThrow({where:{id:draftId}})).revision,1);
    assert.equal(await db.receiptApproval.count(),0);assert.equal(await db.inventoryTransaction.count(),0);
    if(process.env.AR13_BROWSER_EVIDENCE) await panel.screenshot({path:join(process.env.AR13_BROWSER_EVIDENCE,'manual-review.png')});
    console.log('PASS Chrome '+browser.version()+' synthetic touch and keyboard, lost POST, manual readback/cancel/retry, reload, no draft or stock mutation');
  } finally {await browser.close();}
}
