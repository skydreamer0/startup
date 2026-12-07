// Optional Mac acceptance only: real Vision against a repo-owned synthetic PNG,
// production Admin, a newly provisioned PG cluster and a synthetic account.
// No native endpoint, no automation of approvals and no dispatch to any worker.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
import type {PrismaClient} from '@prisma/client';

export async function macVisionReviewProof(owner:PrismaClient,origin:string,token:string,draft:string){
  const dir=mkdtempSync(join(tmpdir(),'pharmacy-ocr-native-'));
  const tools=resolve('../../../scripts/ocr-evaluation/vision');
  const execPath=join(dir,'VisionOCR'), image=join(tools,'synthetic-conflicting.png');
  const {chromium}=createRequire(resolve('../pos-ui/package.json'))('@playwright/test');
  let browser;
  try{
    assert.equal(process.platform,'darwin');
    execFileSync('/usr/bin/swiftc',['-O','-module-cache-path',join(dir,'module-cache'),join(tools,'VisionOCR.swift'),'-o',execPath],{timeout:100000});
    const before=await owner.receivingDraftRevision.findMany({where:{draftId:draft},orderBy:{revision:'asc'}});
    browser=await chromium.launch({headless:true,executablePath:process.env.AR14_CHROME});
    const context=await browser.newContext({viewport:{width:390,height:844}});
    await context.addInitScript((jwt:string)=>localStorage.setItem('accessToken',jwt),token);
    const page=await context.newPage();page.setDefaultTimeout(10000);
    await page.goto(origin+'/receiving?draft='+draft);
    const card=page.getByRole('region',{name:'這個版本的收貨原圖'});
    await card.getByLabel('選擇 PNG 原圖').setInputFiles(image);
    await card.getByRole('button',{name:'保存原圖',exact:true}).click();
    await card.getByText('原圖已保存至草稿 v2，尚未入庫或過帳。').waitFor();
    await card.getByRole('button',{name:'查詢已保存原圖'}).click();
    await card.getByRole('button',{name:'離線 OCR 核對'}).first().click();
    const panel=page.getByRole('region',{name:'離線 OCR 人工核對'});
    const pending=page.waitForEvent('download');
    await panel.getByRole('button',{name:'下載離線辨識用識別檔'}).click();
    const binding=join(dir,'binding.json');await (await pending).saveAs(binding);
    const started=performance.now();
    const proposal=execFileSync('/usr/bin/python3',[join(tools,'prepare_review.py'),'--engine',execPath,'--binding',binding,'--png',image],{timeout:25000});
    const elapsed=Math.round(performance.now()-started),v=JSON.parse(proposal.toString());
    assert.equal(v.binding.draftId,draft);assert.equal(v.binding.revision,2);
    assert.ok(v.fields.lot.length>=2);assert.equal(v.reviewRequired,true);
    const input=panel.getByLabel('選擇本機 OCR 建議檔');
    const stale={...v,binding:{...v.binding,revision:1}};
    await input.setInputFiles({name:'stale.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(stale))});
    await panel.getByRole('alert').waitFor();
    assert.equal(await panel.getByRole('checkbox').count(),0);
    await input.setInputFiles({name:'proposal.json',mimeType:'application/json',buffer:proposal});
    await panel.getByText('已逐欄核對 0/6；未寫入草稿或過帳。').waitFor();
    const lot=panel.getByRole('group',{name:'批號',exact:true});
    await lot.getByText('有多筆辨識，不會自動選擇或合併。').waitFor();
    await lot.getByRole('button',{name:/看原圖位置/}).first().click();
    await panel.getByLabel('來源文字範圍').waitFor();
    await lot.getByLabel('批號人工核對值').fill('SYN-MANUAL-CORRECTION');
    await lot.getByRole('checkbox').click();
    await panel.getByText('已逐欄核對 1/6；未寫入草稿或過帳。').waitFor();
    await lot.getByLabel('批號人工核對值').fill('SYN-EDIT-AGAIN');
    assert.equal(await lot.getByRole('checkbox').isChecked(),false);
    const methods:string[]=[];
    page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/'))methods.push(r.method());});
    for(const [i,check] of (await panel.getByRole('checkbox').all()).entries()){
      await check.click();
      await panel.getByText('已逐欄核對 '+(i+1)+'/6；未寫入草稿或過帳。').waitFor();
    }
    await panel.getByText('已逐欄核對 6/6；未寫入草稿或過帳。').waitFor();
    assert.equal(await owner.receiptDelivery.count(),0);
    assert.equal(await owner.inventoryTransaction.count(),0);
    assert.deepEqual(await owner.receivingDraftRevision.findMany({where:{draftId:draft},orderBy:{revision:'asc'}}),before);
    assert.equal(methods.some(m=>!['GET','HEAD','OPTIONS'].includes(m)),false);
    // Leave the existing view open and attempt a new confirmation after a
    // live original-read revoke; do not reselect a local file.
    await lot.getByRole('checkbox').uncheck();
    const member=await owner.receivingDraft.findUniqueOrThrow({where:{id:draft}});
    const readGrant=await owner.rolePermission.findFirstOrThrow({where:{role:{userRoles:{some:{userId:member.ownerId}}},permission:{action:'read',resource:'receipt_originals'}},select:{roleId:true,permissionId:true}});
    await owner.rolePermission.delete({where:{roleId_permissionId:readGrant}});
    await lot.getByRole('checkbox').click();
    await page.getByText('登入或權限已變更，已隱藏草稿。請重新登入後開啟。').waitFor();
    assert.equal(await page.getByAltText('已核對識別碼的收貨原圖').count(),0);
    assert.equal(await page.getByLabel('批號人工核對值').count(),0);
    await owner.rolePermission.create({data:readGrant});
    assert.deepEqual(await owner.receivingDraftRevision.findMany({where:{draftId:draft},orderBy:{revision:'asc'}}),before);
    assert.equal(await owner.receiptDelivery.count(),0);assert.equal(await owner.inventoryTransaction.count(),0);
    async function reopen(){
      await card.getByRole('button',{name:'查詢已保存原圖'}).click();
      await card.getByRole('button',{name:'離線 OCR 核對'}).first().click();
      await panel.getByAltText('已核對識別碼的收貨原圖').waitFor();
    }
    await page.reload();
    await reopen();
    let downloads=0;page.on('download',()=>downloads++);
    // Fetch the genuine authorized v2 response but hold its delivery. Closing
    // the panel must abort the pending export even if that response was valid.
    const endpoint=origin+'/api/v1/admin/receiving-drafts/'+draft;
    let reached!:()=>void,release!:()=>void,completed!:()=>void;
    const captured=new Promise<void>(resolve=>{reached=resolve;});
    const hold=new Promise<void>(resolve=>{release=resolve;});
    const done=new Promise<void>(resolve=>{completed=resolve;});
    await page.route(endpoint,async route=>{
      try{const response=await route.fetch();assert.equal(response.status(),200);reached();await hold;await route.fulfill({response});}
      finally{completed();}
    },{times:1});
    const exportButton=panel.getByRole('button',{name:'下載離線辨識用識別檔'});
    await Promise.all([captured,exportButton.click()]);
    await panel.getByRole('button',{name:'關閉並清除核對筆記'}).click();
    release();await done;
    assert.equal(await panel.count(),0);
    assert.equal(downloads,0);
    await reopen();
    await input.setInputFiles({name:'proposal.json',mimeType:'application/json',buffer:proposal});
    await panel.getByText('已逐欄核對 0/6；未寫入草稿或過帳。').waitFor();
    await panel.getByLabel('批號人工核對值').fill('SYN-OLD-NOTE');
    // Simulate tab visibility in real Chrome without depending on Mac focus.
    const visibility=async (state:'hidden'|'visible')=>page.evaluate((next:string)=>{
      Object.defineProperty(document,'visibilityState',{configurable:true,value:next});
      document.dispatchEvent(new Event('visibilitychange'));
    },state);
    await visibility('hidden');
    await panel.getByAltText('已核對識別碼的收貨原圖').waitFor({state:'hidden'});
    assert.equal(await panel.getByLabel('批號人工核對值').count(),0);
    const v2=await owner.receivingDraft.findUniqueOrThrow({where:{id:draft}});
    const changed=await fetch(endpoint,{method:'PUT',headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({expectedRevision:2,payload:v2.payload})});
    assert.equal(changed.status,200);
    await visibility('visible');
    await card.getByText('無法重新確認原圖權限與版本，已關閉核對。').waitFor();
    assert.equal(await page.getByAltText('已核對識別碼的收貨原圖').count(),0);
    assert.equal(await page.getByLabel('批號人工核對值').count(),0);
    assert.equal(downloads,0);
    assert.equal(await owner.receivingDraftRevision.count({where:{draftId:draft}}),before.length+1);
    console.log('PASS an open OCR review clears on live read revoke before confirmation, suppresses export after close with delayed authorized read, and rejects a superseded revision on restored visibility');
    console.log('PASS real macOS Vision revision 3 '+elapsed+'ms, source '+v.binding.sha256+', conflicting lots '+v.fields.lot.length+'; 390px Chrome rejected stale version, showed page/region and manual revision, no draft or stock writes');
  }finally{try{if(browser)await browser.close();}finally{rmSync(dir,{recursive:true,force:true});}}
}
