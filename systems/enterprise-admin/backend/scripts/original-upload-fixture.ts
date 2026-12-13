// Only invoked by receipt-original-native.mjs inside its freshly owned cluster.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {crc32,deflateSync} from 'node:zlib';
import {request} from 'node:http';
import type {PrismaClient} from '@prisma/client';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
type DoHttp=(path:string,token:string,init?:RequestInit)=>Promise<Response>;
export async function originalUploadProof(owner: PrismaClient,http:DoHttp,actor:{tenantId:string;id:string;token:string},other:{id:string;token:string},foreign:{id:string;token:string},draft:string,origin:string) {
  const png=(v:number)=>{
    function chunk(t:string,b:Buffer){const k=Buffer.from(t),o=Buffer.alloc(b.length+12);o.writeUInt32BE(b.length);k.copy(o,4);b.copy(o,8);o.writeUInt32BE(crc32(o.subarray(4,-4)),o.length-4);return o;}
    const h=Buffer.alloc(13);h.writeUInt32BE(1);h.writeUInt32BE(1,4);h[8]=8;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),chunk('IDAT',deflateSync(Buffer.from([0,v]))),chunk('IEND',Buffer.alloc(0))]);
  };
  const bytes=png(37),sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex'),digest=sha(bytes);
  const base='/'+draft+'/history/2/originals',key=randomUUID(), url=base+'/'+key;
  const put=(path:string,token:string,data=bytes,headers:Record<string,string>={})=>http(path,token,{method:'PUT',
    headers:{'content-type':'image/png','x-original-sha256':sha(data),...headers},body:new Uint8Array(data)});
  assert.equal((await put(url,actor.token)).status,403,'read alone must not allow uploads');
  const cap=await owner.permission.upsert({where:{action_resource:{action:'upload',resource:'receipt_originals'}},create:{action:'upload',resource:'receipt_originals',description:'Fixture only'},update:{}});
  const role=(await owner.userRole.findFirstOrThrow({where:{userId:actor.id}})).roleId;
  const permission={roleId:role,permissionId:cap.id};
  const allow=()=>owner.rolePermission.create({data:permission});
  await allow();
  for(const who of [other,foreign]){
    const r=(await owner.userRole.findFirstOrThrow({where:{userId:who.id}})).roleId;
    await owner.rolePermission.create({data:{roleId:r,permissionId:cap.id}});
    assert.equal((await put(url,who.token)).status,404);
  }
  const both=await Promise.all([put(url,actor.token),put(url,actor.token)]);
  for(const r of both){assert.equal(r.status,200,await r.clone().text());assert.equal((await r.json()).data.state,'READY');}
  assert.equal(await owner.receiptOriginalRevision.count({where:{id:key}}),1);
  assert.deepEqual(Buffer.from(await (await http(url,actor.token)).arrayBuffer()),bytes);
  assert.equal((await put(url,actor.token,png(42))).status,409);
  assert.deepEqual(Buffer.from(await (await http(url,actor.token)).arrayBuffer()),bytes);
  const listed=await (await http(base,actor.token)).json();
  assert.ok(listed.data.some((x:{id:string})=>x.id===key));
  assert.equal((await put(base+'/'+randomUUID(),actor.token,Buffer.from('not png'))).status,422);
  assert.equal((await put(base+'/'+randomUUID(),actor.token,bytes,{'x-original-sha256':'0'.repeat(64)})).status,422);
  assert.equal((await put(base+'/'+randomUUID(),actor.token,bytes,{'content-type':'application/json'})).status,415);
  // Deterministically fail ONLY this row's publication transaction, after fsync.
  const lost=randomUUID(), lostPath=base+'/'+lost;
  await owner.$executeRawUnsafe("CREATE FUNCTION qa_ar14_publication_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='"+lost+"' THEN RAISE EXCEPTION 'synthetic publication failure'; END IF; RETURN NEW; END $$");
  await owner.$executeRawUnsafe('CREATE TRIGGER qa_ar14_publication_failure BEFORE UPDATE ON receipt_original_revisions FOR EACH ROW EXECUTE FUNCTION qa_ar14_publication_failure()');
  assert.equal((await put(lostPath,actor.token)).status,500);
  assert.equal((await owner.receiptOriginalRevision.findUniqueOrThrow({where:{id:lost}})).state,'STAGED');
  assert.equal((await http(lostPath,actor.token)).status,404);
  await owner.$executeRawUnsafe('DROP TRIGGER qa_ar14_publication_failure ON receipt_original_revisions');
  await owner.rolePermission.delete({where:{roleId_permissionId:permission}});
  assert.equal((await put(lostPath,actor.token)).status,403);
  assert.equal((await owner.receiptOriginalRevision.findUniqueOrThrow({where:{id:lost}})).state,'STAGED');
  await allow();
  assert.equal((await put(lostPath,actor.token)).status,200);
  assert.deepEqual(Buffer.from(await (await http(lostPath,actor.token)).arrayBuffer()),bytes);
  // Force the real *final publication* transaction to wait on the snapshot
  // owner's SHARE lock, after scope establishment and file durability. First
  // park a synthetic single-row insert so the backup lock queues before CAS.
  // Never add hooks or sleeps to the product path.
  const delayed=randomUUID(), delayedPath=base+'/'+delayed;
  await owner.$executeRawUnsafe("CREATE FUNCTION qa_ar14_delay_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='"+delayed+"' THEN PERFORM pg_advisory_xact_lock(1702194,1); END IF; RETURN NEW; END $$");
  await owner.$executeRawUnsafe('CREATE TRIGGER qa_ar14_delay_insert AFTER INSERT ON receipt_original_revisions FOR EACH ROW EXECUTE FUNCTION qa_ar14_delay_insert()');
  const latch=()=>{let resolve!:()=>void;const promise=new Promise<void>(ok=>{resolve=ok;});return {promise,resolve};};
  const sleep=(ms:number)=>new Promise(ok=>setTimeout(ok,ms));
  async function waitForLock(query:string){
    const end=Date.now()+1500;
    do {if((await owner.$queryRawUnsafe<{found:boolean}[]>(query))[0]?.found)return;await sleep(5);}while(Date.now()<end);
    throw new Error('Expected isolated test lock wait was not observed');
  }
  const opened=latch(),releaseInsert=latch(),snapshot=latch(),releaseSnapshot=latch();
  const gate=owner.$transaction(async tx=>{
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1702194,1)`;
    opened.resolve();await releaseInsert.promise;
  },{timeout:5000});
  let backup:Promise<unknown>|undefined;
  let inFlight:Promise<Response>|undefined;
  try{
    await opened.promise;
    inFlight=put(delayedPath,actor.token);
    await waitForLock("SELECT EXISTS(SELECT FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.usename='ar14_runtime' AND l.locktype='advisory' AND NOT l.granted AND l.classid=1702194 AND l.objid=1) AS found");
    backup=owner.$transaction(async tx=>{
      await tx.$executeRaw`LOCK TABLE receipt_original_revisions IN SHARE MODE`;
      snapshot.resolve();await releaseSnapshot.promise;
    },{timeout:5000});
    await waitForLock("SELECT EXISTS(SELECT FROM pg_locks WHERE relation='receipt_original_revisions'::regclass AND mode='ShareLock' AND NOT granted) AS found");
    releaseInsert.resolve();
    await snapshot.promise;
    await waitForLock("SELECT EXISTS(SELECT FROM pg_locks l JOIN pg_stat_activity a USING(pid) WHERE a.usename='ar14_runtime' AND l.relation='receipt_original_revisions'::regclass AND l.mode='RowExclusiveLock' AND NOT l.granted) AS found");
    assert.equal((await owner.receiptOriginalRevision.findUniqueOrThrow({where:{id:delayed}})).state,'STAGED');
    await owner.rolePermission.delete({where:{roleId_permissionId:permission}});
    releaseSnapshot.resolve();
    const denied=await inFlight;assert.equal(denied.status,403,await denied.text());
    assert.equal((await owner.receiptOriginalRevision.findUniqueOrThrow({where:{id:delayed}})).state,'STAGED');
    assert.equal((await http(delayedPath,actor.token)).status,404);
    await allow();
    assert.equal((await put(delayedPath,actor.token)).status,200);
    console.log('PASS runtime default REPEATABLE READ: witnessed final publication blocked behind backup SHARE, revoked grant then released lock; HTTP 403, same STAGED row, download 404, only explicit reauthorization can publish');
  }finally{
    releaseInsert.resolve();releaseSnapshot.resolve();await Promise.allSettled([gate,backup,inFlight]);
    await owner.$executeRawUnsafe('DROP TRIGGER qa_ar14_delay_insert ON receipt_original_revisions');
  }
  // Keep two authenticated uploads open with incomplete bodies. A third cannot
  // consume any reserved slot. POS requests are still dispatched normally.
  const prefix=origin+'/api/v1/admin/receiving-drafts';
  const posCap=await owner.permission.upsert({where:{action_resource:{action:'manage',resource:'pos'}},create:{action:'manage',resource:'pos'},update:{}});
  const cashierRole=(await owner.userRole.findFirstOrThrow({where:{userId:other.id}})).roleId;
  await owner.rolePermission.create({data:{roleId:cashierRole,permissionId:posCap.id}});
  const category=await owner.productCategory.create({data:{name:'Synthetic exact category',tenantId:actor.tenantId}});
  const heldIds=[randomUUID(),randomUUID()];
  const held=Array.from({length:2},(_,i)=>{
    const req=request(prefix+base+'/'+heldIds[i],{method:'PUT',headers:{authorization:'Bearer '+actor.token,
      'content-type':'image/png','content-length':String(bytes.length),'x-original-sha256':digest}});
    req.on('error',()=>{});req.write(bytes.subarray(0,2));return req;
  });
  try {
    let busy=false;
    for(let i=0;i<30&&!busy;i++){await new Promise(ok=>setTimeout(ok,25));busy=(await put(url,actor.token)).status===503;}
    assert.equal(busy,true);
    const elapsed:number[]=[];
    for(let i=0;i<5;i++){
      const t=performance.now();
      const r=await fetch(origin+'/api/v1/admin/pos/categories',{headers:{authorization:'Bearer '+other.token},signal:AbortSignal.timeout(2000)});
      assert.equal(r.status,200);assert.deepEqual((await r.json()).data,[{id:category.id,name:category.name}]);
      elapsed.push(Math.ceil(performance.now()-t));
    }
    console.log('OBSERVED 5 authenticated real POS category reads during two incomplete PNG uploads, ms: '+elapsed.join(',')+' (not a checkout benchmark)');
    // Revoke in the interval BETWEEN route authentication and complete upload;
    // when this same connection resumes, it must not even reserve a STAGED row.
    await owner.rolePermission.delete({where:{roleId_permissionId:permission}});
    const stopped=new Promise<number>((ok,fail)=>held[0].once('response',response=>{response.resume();ok(response.statusCode??0);}).once('error',fail));
    held[0].end(bytes.subarray(2));
    assert.equal(await stopped,403);
    assert.equal(await owner.receiptOriginalRevision.count({where:{id:heldIds[0]}}),0);
    await allow();
  } finally {held.forEach(req=>req.destroy());}
  let released=false;
  for(let i=0;i<30&&!released;i++){await new Promise(ok=>setTimeout(ok,25));released=(await put(url,actor.token)).status===200;}
  assert.equal(released,true);
  if(process.env.AR14_CHROME){
    const {chromium}=createRequire(resolve('../pos-ui/package.json'))('@playwright/test');
    const browser=await chromium.launch({headless:true,executablePath:process.env.AR14_CHROME});
    try {
      const context=await browser.newContext({viewport:{width:390,height:844}});
      await context.addInitScript((jwt:string)=>localStorage.setItem('accessToken',jwt),actor.token);
      const page=await context.newPage();page.setDefaultTimeout(7500);
      assert.equal((await page.goto(origin+'/receiving?draft='+draft))?.status(),200,'receiving fixture entry');
      const card=page.getByRole('region',{name:'這個版本的收貨原圖'});
      await card.getByLabel('選擇 PNG 原圖').setInputFiles({name:'fixture.png',mimeType:'image/png',buffer:bytes});
      await card.getByRole('button',{name:'保存原圖',exact:true}).click();
      await card.getByText('原圖已保存至草稿 v2，尚未入庫或過帳。').waitFor();
      await page.reload();
      await card.getByRole('button',{name:'查詢已保存原圖'}).click();
      const download=page.waitForEvent('download');
      await card.getByRole('button',{name:/下載原圖/}).first().click();
      const stream=await (await download).createReadStream(),parts=[];
      for await(const part of stream) parts.push(part);
      assert.deepEqual(Buffer.concat(parts),bytes);
      console.log('PASS real Chrome '+browser.version()+' 390px viewport: built Admin receipt -> upload -> page reload -> query exact revision -> download identical bytes (not physical mobile)');

      // A second real Admin draft has no seeded originals. Put the file in v1,
      // then use the ordinary save to establish v2 without carrying the file.
      const historyBytes=png(43);
      await page.goto(origin+'/receiving');
      await page.getByRole('button',{name:'新增私人草稿'}).click();
      const title=page.getByLabel('草稿名稱');
      const save=page.getByRole('button',{name:'保存草稿'});
      await title.fill('Synthetic original history v1');
      await save.click();
      await page.waitForURL(/\?draft=[0-9a-f-]{36}$/);
      const historicalDraft=new URL(page.url()).searchParams.get('draft');
      assert.match(historicalDraft??'',/^[0-9a-f-]{36}$/);
      await card.getByRole('heading',{name:'收貨原圖 · v1'}).waitFor();
      await card.getByLabel('選擇 PNG 原圖').setInputFiles({name:'historical-fixture.png',mimeType:'image/png',buffer:historyBytes});
      await card.getByRole('button',{name:'保存原圖',exact:true}).click();
      await card.getByText('原圖已保存至草稿 v1，尚未入庫或過帳。').waitFor();
      await title.fill('Synthetic original history v2');
      await save.click();
      await card.getByRole('heading',{name:'收貨原圖 · v2'}).waitFor();
      await card.getByRole('button',{name:'查詢已保存原圖'}).click();
      await card.getByText('此版本沒有已保存原圖。').waitFor();
      assert.equal(await card.getByLabel('選擇 PNG 原圖').count(),1);
      const historic=page.getByRole('region',{name:'歷史版本收貨原圖'});
      await page.getByRole('button',{name:'查看版本歷史'}).click();
      const first=page.getByRole('button',{name:/^版本 1 · /});
      const second=page.getByRole('button',{name:/^版本 2 · /});
      const listHistory=()=>historic.getByRole('button',{name:'查詢已保存原圖'}).click();
      const file=historic.getByRole('button',{name:/下載原圖/});
      await first.click();
      await historic.getByRole('heading',{name:'歷史原圖 · v1'}).waitFor();
      assert.equal(await historic.getByRole('button',{name:'保存原圖',exact:true}).count(),0);
      assert.equal(await historic.getByLabel('選擇 PNG 原圖').count(),0);
      assert.equal(await title.inputValue(),'Synthetic original history v2');
      await listHistory();
      const historicalDownload=page.waitForEvent('download');
      await file.click();
      const historicStream=await (await historicalDownload).createReadStream(),historicParts=[];
      for await(const part of historicStream) historicParts.push(part);
      assert.deepEqual(Buffer.concat(historicParts),historyBytes);
      assert.equal(sha(Buffer.concat(historicParts)),sha(historyBytes));

      // Delay only delivery to this test browser, not the real HTTP API. Move
      // to another revision after exact v1 bytes are already on the wire.
      const oldBase='/'+historicalDraft+'/history/1/originals';
      const listResponse=await http(oldBase,actor.token);
      assert.equal(listResponse.status,200);
      const oldRows=(await listResponse.json()).data;
      assert.equal(oldRows.length,1);
      const oldFileUrl=origin+'/api/v1/admin/receiving-drafts'+oldBase+'/'+oldRows[0].id;
      const captured=latch(), releaseResponse=latch(), delivered=latch();
      let observedDownloads=0;
      const observe=()=>{observedDownloads++;};
      page.on('download',observe);
      await page.route(oldFileUrl,async route=>{
        try{
          const response=await route.fetch();
          assert.equal(response.status(),200);
          assert.deepEqual(await response.body(),historyBytes);
          captured.resolve();
          await releaseResponse.promise;
          // Chromium may reject fulfillment after the app aborted this request.
          await route.fulfill({response}).catch(()=>{});
        }finally{delivered.resolve();}
      });
      try{
        await file.click();
        const seen=await Promise.race([captured.promise.then(()=>true),sleep(2000).then(()=>false)]);
        assert.equal(seen,true,'expected real historical response paused in the browser');
        const aborted=page.waitForEvent('requestfailed',{predicate:r=>r.url()===oldFileUrl,timeout:3000});
        await second.click();
        await aborted;
        await historic.getByRole('heading',{name:'歷史原圖 · v2'}).waitFor();
      }finally{releaseResponse.resolve();await page.unrouteAll({behavior:'wait'});}
      await delivered.promise;
      await listHistory();
      await historic.getByText('此版本沒有已保存原圖。').waitFor();
      assert.equal(await file.count(),0);
      assert.equal(observedDownloads,0);

      await first.click();
      await listHistory();
      await file.waitFor();
      const readPermission=await owner.rolePermission.findFirstOrThrow({
        where:{roleId:role,permission:{action:'read',resource:'receipt_originals'}},
        select:{roleId:true,permissionId:true},
      });
      await owner.rolePermission.delete({where:{roleId_permissionId:readPermission}});
      try{
        const deniedDownload=page.waitForResponse(r=>r.url()===oldFileUrl);
        await file.click();
        assert.equal((await deniedDownload).status(),403);
        await page.getByText('登入或權限已變更，已隱藏草稿。請重新登入後開啟。').waitFor();
        assert.equal(await historic.count(),0);
        assert.equal(await card.count(),0);
        assert.equal(observedDownloads,0);
      }finally{await owner.rolePermission.create({data:readPermission});page.off('download',observe);}
      await context.close();
      console.log('PASS real Chrome historical v1 original -> save v2 empty -> read-only v1 exact SHA-256 -> switch aborts real pending response -> live 403 clears original state with no download');
    } finally {await browser.close();}
  }
  console.log('PASS upload via restricted PostgreSQL runtime+HTTP: read-only denied, scoped immutable version, READY bytes, same ID concurrent and changed-content conflict, guarded staging crash and revoked/reapproved retry, budget and abort release; no stock writer');
}
