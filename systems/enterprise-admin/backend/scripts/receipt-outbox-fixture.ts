import { verifyReceiptCutover } from './receipt-hold-cutover';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { PrismaClient } from '@prisma/client';
import { grantFixtureRole } from '../src/__tests__/helpers/live-role-fixture';
import { basePrisma } from '../src/lib/prisma';
import { tenantContext } from '../src/lib/tenant.context';
import { withScopedTransaction } from '../src/platform/access/scoped-db';
import { createPurchaseLine,approveReceipt,postDelivery } from '../src/modules/inventory/operations.service';
import { claimReceipt,indexReceipt,renewReceiptLease } from '../src/platform/jobs/receipt-index';

async function main() {
 const runtime=new URL(process.env.DATABASE_URL!);
 assert.equal(runtime.hostname,'127.0.0.1'); assert.equal(runtime.pathname,'/ar13_test'); assert.equal(runtime.username,'ar13_runtime');
 const ownerUrl=new URL(process.env.AR13_TEST_OWNER!); assert.equal(ownerUrl.host,runtime.host); assert.equal(ownerUrl.pathname,runtime.pathname);
 const db=new PrismaClient({datasourceUrl:ownerUrl.href});
 try {
  const [dir]=await db.$queryRaw<{data_directory:string}[]>`SHOW data_directory`;
  assert.equal(dir.data_directory,process.env.AR13_TEST_OWNED);
  const [role]=await basePrisma.$queryRaw<{safe:boolean}[]>`SELECT NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb)
    AND current_user='ar13_runtime' AS safe FROM pg_roles r WHERE r.rolname=current_user`;
  assert.equal(role.safe,true);
  const setup=async()=>{
   const tenantId=randomUUID(), actorId=randomUUID(), location=randomUUID(), product=randomUUID();
   await db.tenant.create({data:{id:tenantId,name:'Synthetic',slug:tenantId}});
   await db.user.create({data:{id:actorId,tenantId,email:actorId+'@example.invalid',fullName:'QA',passwordHash:'unused'}});
   await db.stockLocation.create({data:{id:location,tenantId,storeId:tenantId,code:'BIN',name:'Test'}});
   await db.product.create({data:{id:product,tenantId,sku:'S',name:'Synthetic',costPrice:1,retailPrice:1}});
   await grantFixtureRole(db,tenantId,actorId,['read:reports','update:products','create:products']);
   return {scope:{tenantId,storeId:tenantId,actorId},location,product};
  };
  const a=await setup(),b=await setup(),scope=a.scope;
  const inRequest=<T>(f:()=>Promise<T>)=>tenantContext.run({...scope,plan:'pro'},f);
  const line=await inRequest(()=>createPurchaseLine({commandId:randomUUID(),productId:a.product,stockLocationId:a.location,orderedQuantity:2}));
  const approval=await inRequest(()=>approveReceipt({commandId:randomUUID(),purchaseLineId:line.id,lineRevision:line.revision,batchNumber:'Q',
   expiryDate:'2099-01-01T00:00:00Z',sourceRevision:'synthetic',unitCost:'1',delivered:1,released:0,quarantined:1,pending:0,rejected:0}));
  const command={commandId:randomUUID(),approvalId:approval.id};
  await db.$executeRawUnsafe('ALTER TABLE receipt_posted_events ADD CONSTRAINT test_fail CHECK(false) NOT VALID');
  await assert.rejects(inRequest(()=>postDelivery(command)));
  assert.equal(await db.receiptDelivery.count(),0);
  assert.equal(await db.checkoutCommand.count({where:{commandId:command.commandId}}),0);
  assert.equal((await db.product.findUniqueOrThrow({where:{id:a.product}})).stockQuantity,0);
  assert.equal((await db.purchaseLine.findUniqueOrThrow({where:{id:line.id}})).deliveredQuantity,0);
  await db.$executeRawUnsafe('ALTER TABLE receipt_posted_events DROP CONSTRAINT test_fail');
  const done=await inRequest(()=>postDelivery(command));
  assert.deepEqual(await inRequest(()=>postDelivery(command)),done);
  const rows=()=>db.$queryRaw<{event_id:string;command_id:string}[]>`SELECT event_id,command_id FROM receipt_posted_events`;
  assert.deepEqual(await rows(),[{event_id:done.id,command_id:command.commandId}]);
  assert.equal((await db.product.findUniqueOrThrow({where:{id:a.product}})).stockQuantity,1);
  assert.equal((await claimReceipt(b.scope)).status,'IDLE');
  console.log('PASS restricted role, UoW fault rollback, original-command replay, and cross-tenant isolation');

  const denied=fork(require.resolve('../src/worker.ts'),[],{execArgv:['--import','tsx'],
   env:{...process.env,DATABASE_URL:ownerUrl.href,PHARMACY_WORKER_TENANT:scope.tenantId,PHARMACY_WORKER_STORE:scope.storeId,
    PHARMACY_WORKER_ACTOR:scope.actorId},stdio:['ignore','ignore','ignore','ipc']});
  const deadline=setTimeout(()=>denied.kill('SIGKILL'),10_000);
  try { assert.deepEqual(await once(denied,'exit'),[1,null],'worker must refuse an owner connection, not run or hang'); }
  finally {clearTimeout(deadline);}
  assert.deepEqual(await db.$queryRaw`SELECT state,fence FROM receipt_posted_events`,[{state:'READY',fence:0}]);
  const plan=await withScopedTransaction(scope,async tx=>{
   await tx.$executeRawUnsafe('SET LOCAL enable_seqscan=off');
   return tx.$queryRawUnsafe(`EXPLAIN (FORMAT JSON) SELECT event_id FROM receipt_posted_events
     WHERE tenant_id=$1 AND store_id=$2 AND state IN ('READY','RUNNING')
       AND (state='READY' OR (state='RUNNING' AND lease_until<=clock_timestamp()))
     ORDER BY occurred_at,event_id LIMIT 1 FOR UPDATE SKIP LOCKED`,scope.tenantId,scope.storeId);
  });
  assert.match(JSON.stringify(plan),/receipt_event_poll_idx/);
  console.log('PASS owner denied before claiming; active-only index eligible for restricted worker poll');

  // Kill a separate process after its committed claim, before local projection.
  const child=fork(__filename,['claim'],{execArgv:['--import','tsx'],env:{...process.env,AR13_SCOPE:JSON.stringify(scope)},stdio:['ignore','ignore','inherit','ipc']});
  const exited=once(child,'exit'); const msg=once(child,'message');
  let stale:{owner:string;eventId:string;fence:number};
  try {
   const [claim]=await Promise.race([msg,exited.then(()=>{throw Error('child exited before durable receipt')})]); assert.equal(claim.status,'CLAIMED');stale=claim.lease;
   assert.equal((await claimReceipt(scope)).status,'IDLE');
  } finally { child.kill('SIGKILL');await exited; }
  // Use the database's lease deadline rather than an assumed scheduling delay.
  await db.$queryRaw`SELECT 1 FROM pg_sleep(GREATEST(0.0,(SELECT EXTRACT(EPOCH FROM lease_until-clock_timestamp())::float8
   FROM receipt_posted_events WHERE event_id=${done.id}))+0.01)`;
  const claims=await Promise.all([claimReceipt(scope),claimReceipt(scope)]);
  const current=claims.find(c=>c.status==='CLAIMED');assert.ok(current?.status==='CLAIMED');
  assert.equal(claims.filter(c=>c.status==='IDLE').length,1);assert.equal(current.lease.fence,stale.fence+1);
  assert.equal(await renewReceiptLease(scope,stale,1000),false);assert.equal(await indexReceipt(scope,stale),false);
  assert.equal(await renewReceiptLease(scope,current.lease,30_000),true);
  assert.equal(await indexReceipt(b.scope,current.lease),false);
  const membership=await db.storeMembership.findFirstOrThrow({where:{tenantId:scope.tenantId,storeId:scope.storeId,userId:scope.actorId}});
  await db.storeMembership.update({where:{id:membership.id},data:{revokedAt:new Date()}});
  await assert.rejects(indexReceipt(scope,current.lease),{statusCode:403});
  await db.storeMembership.update({where:{id:membership.id},data:{revokedAt:null}});
  const reports=await db.rolePermission.findFirstOrThrow({
   where:{roleId:'qa-live-role-'+scope.actorId,permission:{action:'read',resource:'reports'}},select:{roleId:true,permissionId:true}});
  let blocked!:Promise<void>;
  await db.$transaction(async tx=>{
   await tx.$executeRaw`LOCK TABLE receipt_posted_index IN ACCESS EXCLUSIVE MODE NOWAIT`;
   blocked=assert.rejects(indexReceipt(scope,current.lease),{statusCode:403});
   for(let i=0;;i++) {
    const waiting=await tx.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks
      WHERE relation='receipt_posted_index'::regclass AND NOT granted AND mode='RowExclusiveLock'`;
    if(waiting.length===1)break;
    assert.ok(i<60,'worker did not reach the blocked projection');
    await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.025)`;
   }
   await tx.rolePermission.delete({where:{roleId_permissionId:reports}});
  });
  await blocked;
  assert.deepEqual(await db.$queryRaw`SELECT state FROM receipt_posted_events`,[{state:'RUNNING'}]);
  assert.deepEqual(await db.$queryRaw`SELECT event_id FROM receipt_posted_index`,[]);
  await db.rolePermission.create({data:reports});
  console.log('PASS report grant revoked during blocked projection rolls back index and acknowledgement');
  await db.$executeRawUnsafe('ALTER TABLE receipt_posted_index ADD CONSTRAINT test_fail CHECK(false) NOT VALID');
  await assert.rejects(indexReceipt(scope,current.lease));
  await db.$executeRawUnsafe('ALTER TABLE receipt_posted_index DROP CONSTRAINT test_fail');
  assert.deepEqual((await Promise.all([indexReceipt(scope,current.lease),indexReceipt(scope,current.lease)])).sort(),[false,true]);
  assert.equal((await claimReceipt(scope)).status,'IDLE');
  assert.deepEqual(await db.$queryRaw`SELECT event_id FROM receipt_posted_index`,[{event_id:done.id}]);
  assert.deepEqual(await withScopedTransaction(b.scope,tx=>tx.$queryRaw`SELECT event_id FROM receipt_posted_index`),[]);
  console.log('PASS process death/reclaim, two worker race, stale fence, renewal, late revocation, atomic dedup projection');
  // One expired local-only lease has confirmed no external effects: all five
  // execution attempts may be reclaimed, but a sixth execution is forbidden.
  const add=async(label:string)=>{
   const po=await inRequest(()=>createPurchaseLine({commandId:randomUUID(),productId:a.product,stockLocationId:a.location,orderedQuantity:1}));
   const ap=await inRequest(()=>approveReceipt({commandId:randomUUID(),purchaseLineId:po.id,lineRevision:po.revision,batchNumber:label,
    expiryDate:'2099-01-01T00:00:00Z',sourceRevision:'synthetic',unitCost:'1',delivered:1,released:0,quarantined:1,pending:0,rejected:0}));
   return inRequest(()=>postDelivery({commandId:randomUUID(),approvalId:ap.id}));
  };
  const poison=await add('poison');
  for(let n=1;n<=5;n++) {
   const q=await claimReceipt(scope,5);assert.ok(q.status==='CLAIMED');assert.equal(q.lease.fence,n);
   await db.$queryRaw`SELECT 1 FROM pg_sleep(GREATEST(0.0,(SELECT EXTRACT(EPOCH FROM lease_until-clock_timestamp())::float8
    FROM receipt_posted_events WHERE event_id=${poison.id}))+0.01)`;
  }
  assert.equal((await claimReceipt(scope)).status,'DEAD');
  assert.equal((await claimReceipt(scope)).status,'IDLE');
  const healthy=await add('healthy');
  // Exercise actual worker process startup and bounded graceful shutdown.
  const cli=fork(require.resolve('../src/worker.ts'),[],{execArgv:['--import','tsx'],
   env:{...process.env,PHARMACY_WORKER_TENANT:scope.tenantId,PHARMACY_WORKER_STORE:scope.storeId,PHARMACY_WORKER_ACTOR:scope.actorId},
   stdio:['ignore','ignore','inherit','ipc']});
  const cliExit=once(cli,'exit');
  let observed=false;
  try {
   for(let i=0;i<100;i++) {
    const [r]=await db.$queryRaw<{present:boolean}[]>`SELECT EXISTS(SELECT FROM receipt_posted_index WHERE event_id=${healthy.id}) AS present`;
    if(r.present){observed=true;break;}
    await new Promise(r=>setTimeout(r,100));
   }
   assert.ok(observed,'worker did not project healthy receipt');
  } finally { cli.kill('SIGTERM');await cliExit; }
  assert.deepEqual(await cliExit,[0,null]);assert.equal((await claimReceipt(scope)).status,'IDLE');
  console.log('PASS five-claim budget/dead letter, healthy sibling projected by worker entry point, graceful SIGTERM');
  await verifyReceiptCutover(db,scope,add);
 } finally {await db.$disconnect();}
}
if(process.argv[2]==='claim') {
 claimReceipt(JSON.parse(process.env.AR13_SCOPE!),3000).then(result=>{process.send!(result);setInterval(()=>{},60_000);}).catch(()=>process.exit(1));
} else {
 main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>basePrisma.$disconnect());
}
