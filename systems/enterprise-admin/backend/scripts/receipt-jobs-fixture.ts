// The launcher owns a private PG15 cluster. No physical print or OCR engine.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaClient, type OrderPayment } from '@prisma/client';
import rateLimit from 'express-rate-limit';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { basePrisma } from '../src/lib/prisma';
import { assertRuntimeRole } from '../src/platform/access/runtime-role';
import { withScopedTransaction } from '../src/platform/access/scoped-db';
import type { RequestScope } from '../src/platform/access/request-context';
import { claimOcr, renewOcr, failOcr, publishOcr, readOcrStatus, scheduleOcr, cancelOcr, type Binding, type OcrLease } from '../src/platform/jobs/ocr-jobs';
import { runOcr, runOcrOnce } from '../src/platform/jobs/ocr-worker';
import { readReview } from '../src/platform/jobs/ocr-review';
import { loadVisionEngine } from '../src/platform/jobs/vision-engine';
import { prepareReceiptPrint, handoffReceiptPrint, cancelReceiptPrint, readReceiptPrint } from '../src/platform/jobs/receipt-print';

const hash = (input:string|Buffer) => createHash('sha256').update(input).digest('hex');
const binarySha256 = hash('Synthetic adapter only');
const propose = ({draftId,assetId,revision,sha256}:Binding) => readReview({
  schema:'receipt-ocr-review/v1',binding:{schema:'receipt-original-binding/v1',draftId,assetId,revision,sha256},
  engine:'apple-vision',engineRevision:3,reviewRequired:true,coordinates:'oriented-top-left-normalized',
  fields:{productCode:[],productName:[],lot:[{literal:'00I1-5S',confidence:0.99,page:1,bbox:{x:0,y:0,width:0.5,height:0.1}}],
    expiry:[],quantity:[],unit:[]},
},{draftId,assetId,revision,sha256});
const fake = {binarySha256,recognize:async (bytes:Buffer,b:Binding)=>{
  assert.equal(hash(bytes),b.sha256); return propose(b);
}};
async function until(check:()=>Promise<boolean>) {
  for(let i=0;i<100;i++){if(await check())return;await delay(50);}
  throw Error('Timed out waiting for disposable fixture');
}
function childEnv(s:RequestScope) {
  return {NODE_ENV:'test',PATH:process.env.PATH,DATABASE_URL:process.env.DATABASE_URL,
    PHARMACY_RECEIPT_ORIGINAL_ROOT:process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT,PHARMACY_RECEIPT_OCR:'1',
    PHARMACY_WORKER_ACTOR:s.actorId,PHARMACY_WORKER_TENANT:s.tenantId,PHARMACY_WORKER_STORE:s.storeId,
    PHARMACY_WORKER_QUEUE:'receipt-ocr'};
}
async function interrupted(s:RequestScope, mode:'ocr'|'print', intent?:Parameters<typeof prepareReceiptPrint>[1]) {
  const child = fork(__filename,[mode],{execArgv:['--import','tsx'],stdio:['ignore','ignore','inherit','ipc'],
    env:{...childEnv(s),QA_SCOPE:JSON.stringify(s),QA_INTENT:JSON.stringify(intent)}});
  const exit = once(child,'exit');
  const timeout = setTimeout(()=>child.kill('SIGKILL'),7_000);
  try {
    const [msg] = await Promise.race([once(child,'message'),exit.then(()=>{throw Error('child stopped before claim');})]);
    return msg;
  } finally {clearTimeout(timeout);child.kill('SIGKILL');await exit;}
}

async function verify() {
  const runtime=new URL(process.env.DATABASE_URL!), admin=new URL(process.env.AR13_TEST_OWNER!);
  assert.equal(runtime.hostname,'127.0.0.1');assert.equal(runtime.username,'ar13_runtime');
  assert.equal(runtime.pathname,'/ar13_test');assert.equal(admin.host,runtime.host);assert.equal(admin.pathname,runtime.pathname);
  const db=new PrismaClient({datasourceUrl:admin.href});
  let server:Server|undefined;
  try {
    const [dir]=await db.$queryRaw<{data_directory:string}[]>`SHOW data_directory`;
    assert.equal(dir.data_directory,process.env.AR13_TEST_OWNED);
    const dates=await db.$queryRaw<{entry:string}[]>`SELECT concat_ws(E'\\t',table_name,column_name,data_type,datetime_precision,
      is_nullable,coalesce(column_default,'-')) AS entry FROM information_schema.columns
      WHERE table_schema='public' AND table_name IN ('receipt_ocr_jobs','receipt_ocr_proposals','receipt_device_intents')
        AND (data_type LIKE 'timestamp%' OR data_type='date') ORDER BY table_name,column_name`;
    const inventory=readFileSync('../infrastructure/backend/timezone-column-inventory.tsv','utf8').split('\n');
    assert.deepEqual(dates.map(row=>row.entry),inventory.filter(x=>/^receipt_(ocr_jobs|ocr_proposals|device_intents)\t/.test(x)));
    assert.equal(dates.length,6);
    console.log('PASS new job clock columns matched PostgreSQL catalog');
    await assertRuntimeRole(basePrisma);
    const {createApp}=await import('../src/app');
    const {signAccessToken}=await import('../src/lib/jwt');
    const express=(await import('express')).default;
    const site=express();
    if(process.env.AR13_CHROME) {
      const dist=resolve('../admin-ui/dist');
      site.use('/assets',express.static(resolve(dist,'assets')));
      site.get('/receiving',rateLimit({windowMs:60_000,limit:10}),(_req,res)=>res.sendFile('index.html',{root:dist}));
    }
    server=site.use(createApp()).listen(0,'127.0.0.1');await once(server,'listening');
    const address=server.address();assert.ok(address && typeof address!=='string' && address.address==='127.0.0.1');
    const actor=async (tenantId?:string)=>{
      const t=tenantId??(await db.tenant.create({data:{name:'Synthetic',slug:randomUUID(),plan:'pro'}})).id;
      const u=await db.user.create({data:{tenantId:t,fullName:'QA',email:randomUUID()+'@example.invalid',passwordHash:'unused'}});
      await grantFixtureRole(db,t,u.id,['read:products','create:products','upload:receipt_originals','read:receipt_originals','manage:pos']);
      const claims={userId:u.id,tenantId:t,email:u.email};
      return {scope:{tenantId:t,storeId:t,actorId:u.id},token:signAccessToken(claims),
        limited:signAccessToken({...claims,permissions:['read:products']})};
    };
    const a=await actor(),other=await actor(a.scope.tenantId),foreign=await actor(),s=a.scope;
    const png=readFileSync('../../../scripts/ocr-evaluation/vision/synthetic-conflicting.png'),sha256=hash(png);
    async function http(path:string,method='GET',body?:unknown,expected=200,token=a.token) {
      const bytes=Buffer.isBuffer(body);
      const result=await fetch(`http://127.0.0.1:${address.port}/api/v1/admin/receiving-drafts/${path}`,{
        method,body:bytes?body:body===undefined?undefined:JSON.stringify(body),
        headers:{authorization:'Bearer '+token,...(bytes?{'content-type':'image/png','x-original-sha256':sha256}
          :body!==undefined?{'content-type':'application/json'}:{})},signal:AbortSignal.timeout(7_000),
      });
      const text=await result.text();
      assert.equal(result.status,expected,'Unexpected HTTP status '+result.status+' for '+method+' '+path+' '+text.slice(0,80));
      if(path.includes('/ocr') && expected===200)assert.equal(result.headers.get('cache-control'),'private, no-store');
      return JSON.parse(text).data;
    }
    const save=(draftId:string,expectedRevision=0,token=a.token)=>http(draftId,'PUT',{expectedRevision,payload:{
      title:'Human '+expectedRevision,lines:[{id:randomUUID(),reviewed:false,fields:{
        productId:'',baseUnit:'',batchNumber:'',expiryDate:'',quantity:'',note:'',
      }}],
    }},200,token);
    const create=async (token=a.token)=>{
      const draftId=randomUUID(),assetId=randomUUID();
      await save(draftId,0,token);
      const path=`${draftId}/history/1/originals/${assetId}`;
      const upload=await http(path,'PUT',png,200,token);assert.equal(upload.state,'READY');
      return {key:{draftId,assetId,revision:1,sha256},url:path+'/ocr'};
    };
    const first=await create(),post={sha256,predecessor:null};
    assert.deepEqual(await http(first.url),{enabled:true,job:null});
    for(const [token,code] of [[other.token,404],[foreign.token,404],[a.limited,403]] as const){
      await http(first.url,'GET',undefined,code,token);await http(first.url,'POST',post,code,token);
    }
    await http(first.url,'POST',{...post,engine:'untrusted'},400);
    await http(first.url,'POST',{...post,sha256:'0'.repeat(64)},409);
    process.env.PHARMACY_RECEIPT_OCR='0';await http(first.url,'POST',post,503);process.env.PHARMACY_RECEIPT_OCR='1';
    const grant = await db.rolePermission.findFirstOrThrow({where:{roleId:'qa-live-role-'+s.actorId,permission:{action:'read',resource:'receipt_originals'}},
      select:{roleId:true,permissionId:true}});
    // SHARE permits the queue reads but blocks the last INSERT. The grant
    // removed in that wait must roll back the job before it can be claimed.
    let refused!:Promise<void>;
    await db.$transaction(async tx=>{
      await tx.$executeRaw`LOCK TABLE receipt_ocr_jobs IN SHARE MODE NOWAIT`;
      refused=assert.rejects(scheduleOcr(s,first.key,null),{statusCode:403});
      await until(async()=>(await tx.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks
        WHERE relation='receipt_ocr_jobs'::regclass AND NOT granted AND mode='RowExclusiveLock'
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`).length===1);
      await tx.rolePermission.delete({where:{roleId_permissionId:grant}});
    });
    await refused;
    assert.deepEqual(await db.$queryRaw`SELECT id FROM receipt_ocr_jobs`,[]);
    await db.rolePermission.create({data:grant});
    console.log('PASS permission removed during OCR enqueue wait rolls back the unclaimed job');
    const [j,k]=await Promise.all([http(first.url,'POST',post),http(first.url,'POST',post)]);
    assert.equal(j.id,k.id);assert.equal(j.state,'READY');
    assert.equal((await http(first.url+'/'+j.id,'DELETE')).state,'CANCELLED');
    assert.equal((await http(first.url,'POST',post)).state,'CANCELLED');
    assert.equal(await claimOcr(s),null);
    const retry=await http(first.url,'POST',{sha256,predecessor:j.id});
    assert.notEqual(retry.id,j.id);assert.equal((await http(first.url)).job.id,retry.id);
    assert.equal((await http(first.url,'POST',{sha256,predecessor:j.id})).id,retry.id);
    assert.equal((await http(first.url+'/'+j.id,'DELETE')).state,'CANCELLED');
    await http(first.url,'POST',{sha256,predecessor:retry.id},409);
    console.log('PASS scoped HTTP, no-store, token ceiling, owner, digest, strict payload, disabled, duplicate, cancel, manual redrive and delayed replay');

    const stale:OcrLease=await interrupted(s,'ocr');assert.equal(stale.id,retry.id);
    assert.equal(await claimOcr(s),null);
    const isolated=await create(foreign.token);
    const blocked=await scheduleOcr(foreign.scope,isolated.key,null);
    assert.equal(await claimOcr(foreign.scope),null,'no tenant can overlap the stopped child');
    await http(isolated.url+'/'+blocked.id,'DELETE',undefined,200,foreign.token);
    assert.equal(await claimOcr(other.scope),null);
    // The child committed its claim. Advance only by waiting for the actual database deadline.
    await db.$queryRaw`SELECT 1 FROM pg_sleep(GREATEST(0.0,(SELECT EXTRACT(EPOCH FROM lease_until-clock_timestamp())::float8
      FROM receipt_ocr_jobs WHERE id=${stale.id}::uuid))+0.01)`;
    const winners=(await Promise.all([claimOcr(s),claimOcr(s)])).filter((v):v is OcrLease=>v!==null);
    assert.equal(winners.length,1);
    const lease=winners[0];assert.equal(lease.id,retry.id);assert.equal(lease.fence,stale.fence+1);
    assert.equal(await publishOcr(s,stale,propose(stale),binarySha256),false);
    assert.equal(await renewOcr(s,stale),false);
    assert.equal(await renewOcr(s,lease),true);
    assert.equal(await publishOcr(foreign.scope,lease,propose(lease),binarySha256),false);
    await assert.rejects(publishOcr(s,lease,{...propose(lease),reviewRequired:false} as never,binarySha256));
    await db.rolePermission.delete({where:{roleId_permissionId:grant}});
    await assert.rejects(publishOcr(s,lease,propose(lease),binarySha256),{statusCode:403});
    await db.rolePermission.create({data:grant});
    // Revoke while the proposal insert is actually waiting for another
    // transaction. Its previous statement snapshot must not publish results.
    let pending!:Promise<void>;
    await db.$transaction(async tx=>{
      await tx.$executeRaw`LOCK TABLE receipt_ocr_proposals IN ACCESS EXCLUSIVE MODE NOWAIT`;
      pending=assert.rejects(publishOcr(s,lease,propose(lease),binarySha256));
      await until(async()=>(await tx.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks
        WHERE relation='receipt_ocr_proposals'::regclass AND NOT granted AND mode='RowExclusiveLock'`).length===1);
      await tx.rolePermission.delete({where:{roleId_permissionId:grant}});
    });
    await pending;
    assert.deepEqual(await db.$queryRaw`SELECT job_id FROM receipt_ocr_proposals`,[]);
    await db.rolePermission.create({data:grant});
    await db.$transaction(async tx=>{
      await tx.$executeRaw`LOCK TABLE public.receipt_posted_events IN ACCESS EXCLUSIVE MODE NOWAIT`;
      await tx.$executeRaw`COMMENT ON DATABASE ar13_test IS 'pharmacy-recovery-hold:v1:0000000000000000000000000000000000000000000000000000000000000000'`;
    });
    await assert.rejects(publishOcr(s,lease,propose(lease),binarySha256),{errorCode:'RECOVERY_HOLD'});
    await db.$executeRaw`COMMENT ON DATABASE ar13_test IS NULL`;
    await db.$executeRaw`ALTER TABLE receipt_ocr_jobs ADD CONSTRAINT qa_block_publish CHECK (state<>'DONE') NOT VALID`;
    await assert.rejects(publishOcr(s,lease,propose(lease),binarySha256));
    assert.deepEqual(await db.$queryRaw`SELECT job_id FROM receipt_ocr_proposals`,[]);
    await db.$executeRaw`ALTER TABLE receipt_ocr_jobs DROP CONSTRAINT qa_block_publish`;
    assert.deepEqual((await Promise.all([publishOcr(s,lease,propose(lease),binarySha256),
      publishOcr(s,lease,propose(lease),binarySha256)])).sort(),[false,true]);
    assert.equal((await http(first.url)).job.state,'DONE');
    const output=first.url+'/'+retry.id+'/proposal';
    assert.deepEqual(await http(output),propose(lease));
    await http(output,'GET',undefined,404,other.token);
    await http(first.url+'/'+retry.id,'DELETE',undefined,409);
    assert.deepEqual(await withScopedTransaction(other.scope,tx=>tx.$queryRaw`SELECT job_id FROM receipt_ocr_proposals`),[]);
    await db.rolePermission.delete({where:{roleId_permissionId:grant}});
    assert.deepEqual(await withScopedTransaction(s,tx=>tx.$queryRaw`SELECT job_id FROM receipt_ocr_proposals`),[]);
    await http(output,'GET',undefined,403);
    await db.rolePermission.create({data:grant});
    assert.equal((await db.receivingDraft.findUniqueOrThrow({where:{id:first.key.draftId}})).revision,1);
    await save(first.key.draftId,1);
    await http(output,'GET',undefined,409);
    console.log('PASS worker SIGKILL/reclaim, database-wide OCR slot, stale lease, grant and hold, atomic publication rollback, one result, manual Save invalidates lookup');

    const second=await create();
    await scheduleOcr(s,second.key,null);
    const next=await claimOcr(s);assert.ok(next?.id);
    await save(second.key.draftId,1);
    assert.equal(await publishOcr(s,next,propose(next),binarySha256),false);
    assert.deepEqual(await db.$queryRaw`SELECT state FROM receipt_ocr_jobs WHERE id=${next.id}::uuid`,[{state:'STALE'}]);
    const stop=new AbortController().signal;
    const third=await create(),thirdJob=await scheduleOcr(s,third.key,null);
    let cancelled=false;
    await runOcrOnce(s,{binarySha256,recognize:async (_bytes,_source,signal)=>{
      assert.equal((await cancelOcr(s,third.key,thirdJob.id)).state,'CANCELLING');
      assert.equal((await cancelOcr(s,third.key,thirdJob.id)).state,'CANCELLING');
      await delay(5_000,undefined,{signal}).catch(()=>{cancelled=true;});
      return propose(third.key);
    }},stop);
    assert.equal(cancelled,true);assert.equal((await readOcrStatus(s,third.key)).job?.state,'CANCELLED');
    const fourth=await create(),bad=await scheduleOcr(s,fourth.key,null);
    const short=await claimOcr(s);assert.ok(short);
    await runOcr(s,short,{binarySha256,recognize:async (_bytes,_source,signal)=>{
      await delay(1_000,undefined,{signal});return propose(short);
    }},stop,100);
    const failed=await readOcrStatus(s,fourth.key);
    assert.equal(failed.job?.lastError,'TIMEOUT');assert.equal(failed.job?.state,'READY');
    assert.equal(await claimOcr(s),null);
    // Advance only this synthetic job's retry clock and verify the attempt cap.
    for (const fence of [2,3]) {
      await db.$executeRaw`UPDATE receipt_ocr_jobs SET available_at=now() WHERE id=${bad.id}::uuid`;
      const current=await claimOcr(s);assert.ok(current);assert.equal(current.fence,fence);
      assert.equal(await failOcr(s,current,'ENGINE_FAILURE'),true);
    }
    assert.equal((await readOcrStatus(s,fourth.key)).job?.state,'DEAD');assert.equal(await claimOcr(s),null);
    const fifth=await create();
    await scheduleOcr(s,fifth.key,null);await runOcrOnce(s,fake,stop);
    assert.equal((await readOcrStatus(s,fifth.key)).job?.state,'DONE');
    console.log('PASS late proposal after manual correction, in-flight cancellation, timeout/backoff, bounded dead letter, sibling recovery, verified bytes');

    if(process.platform==='darwin') {
      // Use the production entry point and parser with a deterministic synthetic subprocess.
      const sixth=await create(),job=await scheduleOcr(s,sixth.key,null);
      const executable=join(process.env.PHARMACY_RECEIPT_ORIGINAL_ROOT!,'synthetic-vision');
      const program=`#!/usr/bin/python3
import hashlib,sys,json,os
assert 'DATABASE_URL' not in os.environ and int(os.environ['PHARMACY_OCR_WORKER_PID'])==os.getppid()
print(json.dumps(dict(schema=1,engine="apple-vision",engine_revision=3,cpu_only=True,
  source_sha256=hashlib.sha256(sys.stdin.buffer.read()).hexdigest(),languages=["zh-Hant","en-US"],
  observations=[dict(text="批號：00I1-5S",confidence=0.99,bbox=dict(x=0,y=0,width=0.5,height=0.1))])))
`;
      writeFileSync(executable,program,{mode:0o700,flag:'wx'});
      process.env.PHARMACY_OCR_ENGINE=executable;
      process.env.PHARMACY_OCR_ENGINE_SHA256='0'.repeat(64);
      await assert.rejects(loadVisionEngine());
      const missingCpu=program.replace('cpu_only=True','cpu_only=False');
      const missingCpuPath=executable+'-no-cpu';
      writeFileSync(missingCpuPath,missingCpu,{mode:0o700,flag:'wx'});
      process.env.PHARMACY_OCR_ENGINE=missingCpuPath;
      process.env.PHARMACY_OCR_ENGINE_SHA256=hash(missingCpu);
      await assert.rejects((await loadVisionEngine()).recognize(png,sixth.key,stop));
      delete process.env.PHARMACY_OCR_ENGINE;
      delete process.env.PHARMACY_OCR_ENGINE_SHA256;
      const worker=fork(require.resolve('../src/worker.ts'),[],{execArgv:['--import','tsx'],stdio:['ignore','ignore','inherit','ipc'],
        env:{...childEnv(s),PHARMACY_OCR_ENGINE:executable,PHARMACY_OCR_ENGINE_SHA256:hash(program)}});
      const exit=once(worker,'exit');
      try {await until(async ()=>(await readOcrStatus(s,sixth.key)).job?.state==='DONE');}
      finally {worker.kill('SIGTERM');await exit;}
      assert.deepEqual(await exit,[0,null]);
      assert.deepEqual(await http(sixth.url+'/'+job.id+'/proposal'),propose(sixth.key));
      console.log('PASS macOS worker entry point and existing offline parser, wrong binary pin and absent CPU assertion denied, synthetic recognizer only');
    }

    if(process.env.AR13_CHROME) {
      const {verifyOcrBrowser}=await import('./receipt-jobs-browser');
      const {key}=await create();
      await verifyOcrBrowser(db,'http://127.0.0.1:'+address.port,a.token,key.draftId,key.assetId,
        ()=>runOcrOnce(s,fake,stop));
    }

    const key={tenantId:s.tenantId,storeId:s.storeId};
    const customer=await db.customer.create({data:{tenantId:s.tenantId}});
    const product=await db.product.create({data:{tenantId:s.tenantId,sku:'QA',name:'Synthetic',retailPrice:'3.3001',costPrice:'1'}});
    const originalPayments:OrderPayment[]=[];
    async function printIntent(split=false) {
      const tenders=split?[{...key,method:'CASH',amount:'1.1001'},{...key,method:'CARD',amount:'2.2'}]
        :[{...key,method:'CASH',amount:'3.3001'}];
      const order=await db.order.create({data:{...key,customerId:customer.id,
        totalAmount:'3.3001',status:'completed',paymentStatus:'paid',
        payments:{create:tenders},items:{create:{...key,productId:product.id,quantity:1,unitPrice:'3.3001',netAmount:'3.3001'}}},
        include:{payments:true}});
      originalPayments.push(...order.payments);
      return {id:randomUUID(),deviceId:randomUUID(),orderId:order.id,documentSha256:hash('synthetic:'+order.id)};
    }
    const print=await printIntent(true);assert.equal(await prepareReceiptPrint(s,print),'READY');
    assert.equal(await prepareReceiptPrint(s,print),'READY');
    await assert.rejects(prepareReceiptPrint(s,{...print,documentSha256:hash('other')}),{statusCode:409});
    await assert.rejects(readReceiptPrint(other.scope,print),{statusCode:409});
    let sent=0;
    const send=async (request:typeof print)=>{sent++;return {...request,status:'ACCEPTED_UNVERIFIED'};};
    await Promise.all([handoffReceiptPrint(s,print,send),handoffReceiptPrint(s,print,send)]);
    assert.equal(sent,1);assert.equal(await readReceiptPrint(s,print),'ACCEPTED_UNVERIFIED');
    assert.equal(await handoffReceiptPrint(s,print,send),'ACCEPTED_UNVERIFIED');assert.equal(sent,1);
    const cancelledPrint=await printIntent();await prepareReceiptPrint(s,cancelledPrint);
    assert.equal(await cancelReceiptPrint(s,cancelledPrint),'CANCELLED');
    assert.equal(await handoffReceiptPrint(s,cancelledPrint,send),'CANCELLED');assert.equal(sent,1);
    const refunded=await printIntent();await prepareReceiptPrint(s,refunded);
    await db.order.update({where:{id:refunded.orderId},data:{paymentStatus:'refunded'}});
    await assert.rejects(handoffReceiptPrint(s,refunded,send),{statusCode:409});assert.equal(sent,1);
    const paidFlag=await printIntent();await prepareReceiptPrint(s,paidFlag);
    const pay=await db.orderPayment.findFirstOrThrow({where:{...key,orderId:paidFlag.orderId}});
    async function rejectStalePayment() {
      await assert.rejects(prepareReceiptPrint(s,paidFlag),{statusCode:409});
      await assert.rejects(handoffReceiptPrint(s,paidFlag,send),{statusCode:409});
      assert.equal(sent,1);assert.equal(await readReceiptPrint(s,paidFlag),'READY');
    }
    await db.orderPayment.delete({where:{id:pay.id}});
    await rejectStalePayment();
    await db.orderPayment.create({data:{...pay,amount:'3.3'}});
    await rejectStalePayment();
    await db.orderPayment.update({where:{id:pay.id},data:{amount:pay.amount}});
    const item=await db.orderItem.findFirstOrThrow({where:{...key,orderId:paidFlag.orderId}});
    let blockedDispatch!:Promise<void>;
    const refund=await db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT id FROM orders WHERE id=${paidFlag.orderId} FOR UPDATE`;
      blockedDispatch=assert.rejects(handoffReceiptPrint(s,paidFlag,send),{statusCode:409});
      await until(async()=>(await tx.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks
        WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`).length===1);
      return tx.refundFact.create({data:{...key,orderId:paidFlag.orderId,orderItemId:item.id,paymentId:pay.id,
        actorId:s.actorId,commandId:randomUUID(),method:pay.method,currency:'TWD',quantity:1,amount:pay.amount,
        policyVersion:'TEST_ONLY_V1',reason:'Synthetic refund with stale paid marker',businessDate:new Date('2026-12-12')}});
    });
    await blockedDispatch;
    await rejectStalePayment();
    console.log('PASS exact split tender accepted, missing payment, 0.0001 drift and refund during lock wait block dispatch');
    const revoked=await printIntent();await prepareReceiptPrint(s,revoked);
    const posGrant=await db.rolePermission.findFirstOrThrow({
      where:{roleId:'qa-live-role-'+s.actorId,permission:{action:'manage',resource:'pos'}},select:{roleId:true,permissionId:true}});
    await db.rolePermission.delete({where:{roleId_permissionId:posGrant}});
    await assert.rejects(handoffReceiptPrint(s,revoked,send),{statusCode:403});assert.equal(sent,1);
    assert.deepEqual(await withScopedTransaction(s,tx=>tx.$queryRaw`SELECT id FROM receipt_device_intents`),[]);
    await db.rolePermission.create({data:posGrant});
    await cancelReceiptPrint(s,revoked);
    const uncertain=await printIntent();await prepareReceiptPrint(s,uncertain);
    assert.equal(await interrupted(s,'print',uncertain),'adapter entered');
    assert.equal(await readReceiptPrint(s,uncertain),'UNKNOWN');
    assert.equal(await cancelReceiptPrint(s,uncertain),'UNKNOWN');
    assert.equal(await handoffReceiptPrint(s,uncertain,send),'UNKNOWN');assert.equal(sent,1);
    await assert.rejects(prepareReceiptPrint(s,{...uncertain,id:randomUUID()}),{statusCode:409});
    const hung=await printIntent();await prepareReceiptPrint(s,hung);
    assert.equal(await handoffReceiptPrint(s,hung,async ()=>new Promise(()=>{}),30),'UNKNOWN');
    const mismatch=await printIntent();await prepareReceiptPrint(s,mismatch);
    assert.equal(await handoffReceiptPrint(s,mismatch,async()=>({...mismatch,status:'ACCEPTED_UNVERIFIED',deviceId:randomUUID()})),'UNKNOWN');
    assert.deepEqual(await db.orderPayment.findMany({orderBy:{id:'asc'}}),originalPayments.sort((a,b)=>a.id.localeCompare(b.id)));
    assert.deepEqual(await db.refundFact.findMany(),[refund]);
    assert.deepEqual(await db.$queryRaw`SELECT count(*)::int AS count FROM receipt_approvals UNION ALL
      SELECT count(*)::int FROM receipt_deliveries UNION ALL SELECT count(*)::int FROM stock_entries`,[{count:0},{count:0},{count:0}]);
    console.log('PASS one print handoff, same-key/hash safeguards, lost acknowledgment after process death, timeout and misbound ACK stay UNKNOWN, no approval/stock/payment writes');
  } finally {
    if(server) {server.close();await once(server,'close');}
    await db.$disconnect();await basePrisma.$disconnect();
  }
}
if (process.argv[2]==='ocr') {
  claimOcr(JSON.parse(process.env.QA_SCOPE!)).then(result=>{process.send!(result);setInterval(()=>{},60_000);});
} else if(process.argv[2]==='print') {
  void handoffReceiptPrint(JSON.parse(process.env.QA_SCOPE!),JSON.parse(process.env.QA_INTENT!),async()=>{
    process.send!('adapter entered');return new Promise(()=>{});
  });
} else verify().catch(error=>{console.error(error);process.exitCode=1;});
