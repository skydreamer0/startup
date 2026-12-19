// Optional browser leg of the owned, seeded PG runner. No existing profiles or credentials.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import express from 'express';
const {chromium, expect}=createRequire(new URL('../../pos-ui/package.json',import.meta.url))('@playwright/test');
async function site(api,dist){
    const web=express();web.use('/api',(req,res)=>{req.url='/api'+req.url;api(req,res);});
    // The isolated browser listener serves a fixed build document; requests
    // must not initiate individual filesystem reads of the SPA fallback.
    const indexHtml=await readFile(join(dist,'index.html'),'utf8');
    web.use(express.static(dist,{index:false}));
    web.get(/.*/u,(_req,res)=>res.type('html').send(indexHtml));
    const server=web.listen(0,'127.0.0.1');await once(server,'listening');return [server,'http://127.0.0.1:'+server.address().port];
}
async function login(page,origin,{email,password}){
    assert.equal((await page.goto(origin+'/login'))?.status(),200,'inventory fixture entry');
    await page.locator('#login-email').fill(email);
    await page.locator('#login-password').fill(password);await page.locator('#login-submit').click();
    await page.waitForFunction(()=>!!localStorage.getItem('accessToken'));
}
async function checkReceiptReconnect(page,origin,seal,width){
    const ctx=page.context(),writes=[];
    const route='**/api/v1/admin/product-batches**';
    const readOnly=r=>{
        if(r.request().method()==='GET')return r.fallback();
        writes.push(r.request().method());return r.abort();
    };
    await page.route(route,readOnly);
    try{
        await page.goto(origin+'/inventory/batches');
        const count=page.getByText(/筆（本次載入）/);
        const open=page.getByRole('button',{name:'+ 登記批次進貨',exact:true});
        const dialog=page.getByRole('dialog',{name:'登記批次進貨'});
        const choice=dialog.getByLabel('商品',{exact:true});
        const lot=dialog.getByLabel('批號',{exact:true});
        const submit=dialog.getByRole('button',{name:'登記進貨',exact:true});
        await expect(count).toBeVisible();
        await open.click();await expect(choice).toBeEnabled();
        await page.keyboard.press('Escape');await expect(open).toBeFocused();
        await ctx.setOffline(true);
        let paused;
        try{
            await page.waitForFunction(()=>!navigator.onLine);
            await page.getByRole('button',{name:'到期／30天內需處理'}).click();
            await expect(page.getByRole('alert')).toContainText('批次查詢已暫停');
            await expect(page.getByText(/目前沒有到期/)).toHaveCount(0);
            await expect(count).toHaveCount(0);
            paused=await seal(page,'receipt-paused-'+width);
            await open.click();await expect(dialog.getByRole('alert')).toContainText('草稿已保留');
            await choice.selectOption({index:1});
            await lot.fill('SYNTHETIC-UNSUBMITTED');
            await dialog.getByLabel('到期日').fill('2099-01-01');
            await dialog.getByLabel('數量',{exact:true}).fill('4');
            await dialog.getByLabel('進貨成本').fill('20');
            await expect(submit).toBeDisabled();
        }finally{await ctx.setOffline(false);}
        await expect(submit).toBeEnabled();
        await expect(lot).toHaveValue('SYNTHETIC-UNSUBMITTED');
        await expect(dialog.getByLabel('驗收狀態')).toHaveValue('QUARANTINE');
        await page.keyboard.press('Escape');await expect(open).toBeFocused();
        await expect(count).toBeVisible();
        assert.deepEqual(writes,[],'reconnecting must not register a receipt');
        return {name:'receipt-reconnect',width,paused};
    }finally{await page.unroute(route,readOnly);}
}
export async function checkWorkbenchBrowser(app,fixture,executablePath){
    assert.match(fixture.email,/@fixture\.invalid$/);
    const out=process.env.PHARMACY_WORKBENCH_EVIDENCE;assert.ok(out,'empty evidence directory path is required');
    await mkdir(out,{recursive:true});
    const report={candidate:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),browser:null,results:[],journeys:[],notRun:['physical iPad / Safari','physical IME','VoiceOver','store operator']};
    const after=await site(app,resolve('../admin-ui/dist'));
    const baselineDist=join(dirname(resolve(out)),'baseline-admin-dist');
    const hasBefore=await stat(join(baselineDist,'index.html')).then(()=>true,()=>false);
    const before=hasBefore?await site(app,baselineDist):null;
    async function seal(page,key){
        const name=key+'.png',file=join(out,name);
        await page.screenshot({path:file,animations:'disabled'});
        return {file:name,sha256:createHash('sha256').update(await readFile(file)).digest('hex')};
    }
    const errors=[];
    try{
        for(const [width,height,zoom] of [[320,850,1],[390,844,1],[768,1024,1],[1024,768,1],[1440,900,1],[1920,1080,1],[1280,900,2]]){
            const profile=await mkdtemp(join(tmpdir(),'iw-owned-profile-'));let ctx;
            try{
                await mkdir(join(profile,'Default'));
                await writeFile(join(profile,'Default','Preferences'),JSON.stringify({partition:{default_zoom_level:{x:Math.log(zoom)/Math.log(1.2)}}}));
                ctx=await chromium.launchPersistentContext(profile,{executablePath,headless:true,viewport:{width,height},timezoneId:'America/Los_Angeles',args:['--disable-background-networking']});
                await ctx.route('**/*',r=>[after[1],before?.[1]].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
                const page=ctx.pages()[0];page.setDefaultTimeout(6500);
                page.on('pageerror',e=>errors.push(String(e.message)));
                report.browser=await page.evaluate(()=>navigator.userAgent);
                for(const [name,env] of [['before',before],['after',after]]){
                    if(!env)continue;
                    const origin=env[1];await login(page,origin,fixture);
                    await page.goto(origin+'/inventory'+(name==='after'?'?view=workbench':''));
                    const focusItem=page.getByRole('button',{name:/A 綜合庫存藥品/});
                    if(name==='before')await expect(page.getByText('A 綜合庫存藥品',{exact:true}).first()).toBeVisible();
                    else await expect(focusItem).toBeVisible();
                    const geom=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,dpr:devicePixelRatio}));
                    const shot=await seal(page,name+'-'+width+'-'+zoom+'x');
                    report.results.push({name,width,height,zoom,...geom,requestedWidth:width,...shot});
                    if(name==='before'){
                        if(width===1440||width===768||width===390){
                            const start=Date.now();
                            await page.getByRole('button',{name:'商品操作 A 綜合庫存藥品'}).click();
                            await page.getByRole('button',{name:'查看 A 綜合庫存藥品 的批次'}).click();
                            await expect(page.getByText('正式庫位混合',{exact:true})).toBeVisible();
                            report.journeys.push({name:'before',width,toBatchActions:2,
                                locationColumn:await page.getByRole('columnheader',{name:'庫位',exact:true}).count(),
                                sellableColumn:await page.getByRole('columnheader',{name:'可售',exact:true}).count(),
                                sequenceMs:Date.now()-start});
                        }
                        continue;
                    }
                    assert.ok(geom.scroll<=geom.width+1,'page overflow at '+width+': '+JSON.stringify(geom));
                    assert.ok(Math.abs(geom.width-width/zoom)<=2,'native zoom not applied: '+JSON.stringify(geom));
                    const buttons=await page.locator('.iw button:visible,.iw input:visible,.iw select:visible,.iw a:visible').evaluateAll(es=>es.map(e=>e.getBoundingClientRect().height));
                    assert.ok(buttons.length>4&&buttons.every(h=>h>=43.9),'touch height below 44: '+buttons);
                    // Contrast from the browser's computed foreground and nearest opaque painted background.
                    const ratios=await page.locator('.iw-head h1,.iw-note,.iw-table th,.iw-product strong,.iw-state,.iw-filters button').evaluateAll(els=>{
                        const parse=color=>color.match(/[.\d]+/g).map(Number);
                        const luminance=color=>parse(color).slice(0,3).map(c=>c/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
                        return els.filter(el=>el.getBoundingClientRect().width>0).map(el=>{
                            let bg='rgb(255,255,255)';for(let e=el;e;e=e.parentElement){const b=getComputedStyle(e).backgroundColor;if(parse(b)[3]!==0){bg=b;break;}}
                            const a=luminance(getComputedStyle(el).color),b=luminance(bg);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
                        });
                    });
                    assert.ok(ratios.length>3&&Math.min(...ratios)>=4.5,'contrast '+Math.min(...ratios));
                    report.results.at(-1).sampledMinContrast=Number(Math.min(...ratios).toFixed(2));
                    if(width===1440 || width===768 || width===390){
                        const start=Date.now();
                        await focusItem.focus();await page.keyboard.press('Enter');
                        const pane=page.getByRole('complementary',{name:'A 綜合庫存藥品'});await expect(pane.getByRole('heading',{name:'A 綜合庫存藥品'})).toBeFocused();
                        await expect(pane).toContainText('A-03 架位 A-03');await expect(pane).toContainText('50 顆');
                        await expect(pane).toContainText('20 顆');await expect(pane).toContainText('30 顆');
                        await seal(page,'detail-'+width);
                        await pane.getByRole('button',{name:'查看批次與追溯'}).click();
                        await expect(page.getByRole('heading',{name:'商品批次'})).toBeFocused();
                        await expect(page.getByText('正式庫位混合',{exact:true})).toBeVisible();
                        await expect(page.getByText('同租戶另一店',{exact:true})).toHaveCount(0);
                        const opener=page.getByRole('button',{name:'查看批次 正式庫位混合 的來源與售出分攤'});
                        const trace=page.getByRole('dialog',{name:/批次 正式庫位混合/});
                        const receipts=trace.getByRole('heading',{name:'已連結進貨紀錄'});
                        await opener.focus();await page.keyboard.press('Enter');
                        await expect(receipts).toBeVisible();
                        let paused;
                        await ctx.setOffline(true);
                        try {
                            await page.waitForFunction(()=>!navigator.onLine);
                            await trace.getByRole('button',{name:'重新載入來源'}).click();
                            await expect(trace.getByRole('alert')).toContainText('來源查詢已暫停');
                            await expect(receipts).toHaveCount(0);
                            await expect(trace.getByRole('heading',{name:'已連結售出分攤'})).toHaveCount(0);
                            paused=await seal(page,'trace-paused-'+width);
                        } finally { await ctx.setOffline(false); }
                        // The list refresh cancels the old trace. Only an explicit new selection can reopen it.
                        await expect(trace).toHaveCount(0);
                        await expect(opener).toBeFocused();
                        await page.keyboard.press('Enter');
                        await expect(receipts).toBeVisible();
                        await page.keyboard.press('Escape');await expect(opener).toBeFocused();
                        report.journeys.push({name:'batch-trace-reconnect',width,paused});
                        await page.getByRole('button',{name:'返回商品清單'}).click();
                        await expect(pane.getByRole('heading',{name:'A 綜合庫存藥品'})).toBeFocused();
                        await page.keyboard.press('Escape');await expect(focusItem).toBeFocused();
                        const filterStart=Date.now();await page.getByRole('button',{name:/^可售缺貨/}).click();
                        await expect(page.getByRole('button',{name:/B 封鎖批號/})).toBeVisible();
                        await expect(page.getByRole('button',{name:/A 綜合庫存藥品/})).toHaveCount(0);
                        await page.getByLabel('狀態',{exact:true}).selectOption('near-expiry');
                        await expect(page.getByRole('button',{name:/E 效期邊界/})).toBeVisible();
                        await page.getByLabel('分類',{exact:true}).selectOption(fixture.categoryId);
                        await page.getByLabel('品名或 SKU').fill('EXPIRY');await page.getByRole('button',{name:'搜尋',exact:true}).click();
                        await expect(page.locator('.iw tbody tr')).toHaveCount(1);
                        report.journeys.push({name:'after',width,itemToLocationActions:1,roundTripKeyboardApproved:true,filteringSearchMs:Date.now()-filterStart,sequenceMs:Date.now()-start});
                        if(width===1440){
                            const rule='**/api/v1/admin/inventory/operations/overview?*';
                            // Transport failures are deliberate browser fault injections, not evidence of database access denial.
                            for(const code of [500,403]){
                                await page.route(rule,r=>r.fulfill({status:code,json:{success:false,error:{message:'Synthetic transport fault'}}}));
                                await page.getByRole('button',{name:'搜尋',exact:true}).click();
                                await page.reload();await expect(page.getByRole('alert')).toContainText(code===403?'權限不足':'不能判定缺貨');
                                await expect(page.locator('.iw tbody tr')).toHaveCount(0);
                                await page.unroute(rule);
                                await page.getByRole('button',{name:code===403?'重新確認權限':'重新查詢'}).click();
                                await expect(page.locator('.iw tbody tr')).toHaveCount(1);
                            }
                            await ctx.setOffline(true);
                            await page.getByLabel('狀態',{exact:true}).selectOption('all');
                            await expect(page.getByRole('alert')).toContainText('不能判定缺貨');
                            await expect(page.locator('.iw tbody tr')).toHaveCount(0);
                            await ctx.setOffline(false);await expect(page.locator('.iw tbody tr')).toHaveCount(1);
                            report.journeys.push({name:'transport',width,simulatedHttp:[500,403],offlineRecovery:true});
                        }
                        report.journeys.push(await checkReceiptReconnect(page,origin,seal,width));
                    }
                }
            }finally{try{await ctx?.close();}finally{await rm(profile,{recursive:true,force:true});}}
        }
        assert.deepEqual(errors,[],'frontend exceptions');
        await writeFile(join(out,'browser-result.json'),JSON.stringify(report,null,2));
        console.log('WORKBENCH_BROWSER_PASS '+JSON.stringify({screens:report.results.length,journeys:report.journeys.length,before:!!before,sha:report.candidate}));
    }finally{for(const e of [before,after])if(e){e[0].closeAllConnections();await new Promise(r=>e[0].close(r));}}
}
