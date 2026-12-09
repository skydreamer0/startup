import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mock} from 'node:test';
import {PrismaClient} from '@prisma/client';
import request from 'supertest';
import {hashPassword} from '../src/lib/password';
import {proposalDefaults} from '../src/modules/store-policy/rules';
import {taipeiBusinessDay} from '../src/lib/business-day';
import app from '../src/app';
import {basePrisma} from '../src/lib/prisma';
import {requireReconciledDrawers} from '../src/lib/shift-cash-reconciliation';
import type {RequestScope} from '../src/platform/access/request-context';

async function verifyDrawerDayBoundaries(
 owner:PrismaClient, scope:RequestScope, shiftId:string, when:number, orderId?:string,
){
 const {date,start,end}=taipeiBusinessDay(new Date(when));
 const original=await owner.shift.findUniqueOrThrow({where:{id:shiftId}});
 const closingCash=original.closingCash;assert(closingCash);
 const rejected={errorCode:'SHIFT_NOT_RECONCILED',message:'有交易未歸入本營業日班別'};
 for(const zone of ['UTC','Asia/Taipei','America/Los_Angeles']){
  await owner.$transaction(async tx=>{
   const [session]=await tx.$queryRaw<{zone:string}[]>`SELECT set_config('TimeZone',${zone},true) AS zone`;
   assert.equal(session.zone,zone);
   for(const [time,inDay] of [[start.getTime(),true],[end.getTime()-1,true],[start.getTime()-1,false],[end.getTime(),false]] as const){
    const openedAt=new Date(time), closedAt=new Date(Math.max(start.getTime(),time)+1);
    await tx.shift.update({where:{id:shiftId},data:{openedAt,closedAt}});
    if(inDay){
     await assert.doesNotReject(requireReconciledDrawers(tx,scope,date),zone+' '+openedAt.toISOString());
     // The Prisma overlap read must include the same drawer as the raw linkage check.
     await tx.shift.update({where:{id:shiftId},data:{closingCash:closingCash.plus(1)}});
     await assert.rejects(requireReconciledDrawers(tx,scope,date),{errorCode:'SHIFT_COUNT_MISMATCH'});
     await tx.shift.update({where:{id:shiftId},data:{closingCash}});
    }else await assert.rejects(requireReconciledDrawers(tx,scope,date),rejected);
   }
   await tx.shift.update({where:{id:shiftId},data:{openedAt:original.openedAt,closedAt:original.closedAt}});
   if(orderId){
    await tx.order.update({where:{id:orderId},data:{shiftId:null}});
    await assert.rejects(requireReconciledDrawers(tx,scope,date),rejected);
    await tx.order.update({where:{id:orderId},data:{shiftId}});
   }
  });
 }
}

async function fixture(){
 const dsn=new URL(process.env.RC1_FIXTURE_OWNER_URL!), runtimeDsn=new URL(process.env.DATABASE_URL!);
 assert.equal(dsn.pathname,'/rc1_synthetic_policy');assert.equal(dsn.username,'fixture_owner');assert.equal(dsn.hostname,'localhost');
 assert.match(dsn.searchParams.get('host')??'',/\/phrc-[a-zA-Z0-9]+\/policy$/);
 assert.equal(runtimeDsn.searchParams.get('host'),dsn.searchParams.get('host'));assert.equal(runtimeDsn.username,'policy_runtime');
 assert.equal(process.env.NODE_ENV,'production');assert.equal(process.env.PHARMACY_FINANCE_PROFILE,undefined);
 const owner=new PrismaClient({datasourceUrl:dsn.href}), now=Date.now(), yest=now-86400000;
 try {
 if(process.env.RC2_FORMAL_DB_ZONE){
  assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, process.env.TZ);
  for(const [client,role] of [[basePrisma,'policy_runtime'],[owner,'fixture_owner']] as const){
    const [s]=await client.$queryRaw<{zone:string,role:string,local:boolean}[]>`SELECT current_setting('TimeZone') AS zone,current_user::text AS role,inet_client_addr() IS NULL AS local`;
    assert.deepEqual(s,{zone:process.env.RC2_FORMAL_DB_ZONE,role,local:true});
  }
  console.log('FORMAL_MATRIX_ZONE '+JSON.stringify({nodeZone:process.env.TZ,observedDbZone:process.env.RC2_FORMAL_DB_ZONE}));
 }
 const [row]=await owner.$queryRaw<{local:boolean}[]>`SELECT inet_client_addr() IS NULL as local`;assert(row.local);
 const st=await owner.tenant.create({data:{name:'Synthetic Trial',slug:'default',plan:'pro'}});
 const role=await owner.role.create({data:{tenantId:st.id,name:'Synthetic operations'}});
 for(const [action,resource] of [['manage','pos'],['read','shifts'],['manage','shifts'],['read','products'],['update','products'],
 ['create','products'],['release','product_batches'],['read','orders'],['create','orders'],['register','refund']]){
  const p=await owner.permission.upsert({where:{action_resource:{action,resource}},create:{action,resource},update:{}});
  await owner.rolePermission.create({data:{roleId:role.id,permissionId:p.id}});
 }
 const password=randomUUID(), actor=await owner.user.create({data:{tenantId:st.id,fullName:'Synthetic owner',email:'fixture-owner@example.test',
 passwordHash:await hashPassword(password),employeeCode:'ID-RC1-TEST',userRoles:{create:{roleId:role.id}}}});
 await owner.$executeRaw`INSERT INTO store_policy_officers(tenant_id,store_id,actor_id,office,source)
 VALUES(${st.id},${st.id},${actor.id},'OWNER','isolated fixture')`;
 await owner.customer.create({data:{tenantId:st.id,phone:'WALK_IN'}});
 const product=await owner.product.create({data:{tenantId:st.id,sku:'RC1',name:'Synthetic',retailPrice:'20',costPrice:'10'}});
 const loc=await owner.stockLocation.create({data:{tenantId:st.id,storeId:st.id,name:'Shelf',code:'TEST'}});
 mock.timers.enable({apis:['Date'],now:yest});
 const base='/api/v1/admin',stock='/inventory/operations';
 let token='';
 const login=async()=>{const r=await request(app).post(base+'/auth/login').send({email:actor.email,password});
 assert.equal(r.status,200,JSON.stringify(r.body)); token=r.body.data.accessToken;};
 const get=async(path:string,status=200)=>{const r=await request(app).get(base+path).set('Authorization','Bearer '+token);
  assert.equal(r.status,status,path+': '+JSON.stringify(r.body));return r.body.data;};
 const post=async(path:string,body:object,status=200)=>{const r=await request(app).post(base+path).set('Authorization','Bearer '+token).send(body);
  assert.equal(r.status,status,path+': '+JSON.stringify(r.body));return r.body.data;};
 const command=(p:string,b:object,n=200)=>post(stock+p,{commandId:randomUUID(),...b},n);
 const workspace=()=>get(stock+'/workspace?productId='+product.id);
 // Kiosk barcode alone cannot read, change or approve policies for this exact same appointed owner.
 token=(await request(app).post(base+'/pos/staff-login').send({employeeCode:actor.employeeCode}).expect(200)).body.data.accessToken;
 await get('/organization/operating-policy',403);
 await login();
 const pid=randomUUID(), policy='/organization/operating-policy';
 await post(policy,{id:pid,expectedRevision:0,kind:'PROPOSE',rules:proposalDefaults,reason:'Synthetic default trial'});
 await post(policy,{id:randomUUID(),expectedRevision:1,kind:'ACTIVATE',proposalId:pid,reason:'Synthetic owner acceptance'});
 // Product actors are distinct. The app must not list others' memberships; only the scoped officer
 // may test this exact active colleague when opening a shift, and an inactive/other-store target stays hidden.
 const employee=await owner.user.create({data:{tenantId:st.id,fullName:'Synthetic till operator',email:'fixture-till@example.test',
   passwordHash:await hashPassword(password),userRoles:{create:{roleId:role.id}}}});
 const outside=await owner.tenant.create({data:{name:'Synthetic other tenant',slug:'fixture-other',plan:'pro'}});
 const otherEmployee=await owner.user.create({data:{tenantId:outside.id,fullName:'Synthetic other staff',email:'other-store@example.test',passwordHash:await hashPassword(password)}});
 const otherCust=await owner.customer.create({data:{tenantId:outside.id,phone:'WALK_IN'}});
 const otherOrderNum='POS-20000101-99999';
 await owner.order.create({data:{tenantId:outside.id,customerId:otherCust.id,totalAmount:12,status:'completed',paymentStatus:'paid',orderNumber:otherOrderNum,financePolicyVersion:'RC1:'+pid}});
 const [withoutScope]=await basePrisma.$queryRaw<{ok:boolean}[]>`SELECT pharmacy_may_open_colleague_shift(${employee.id}::text) AS ok`;
 assert.equal(withoutScope.ok,false);
 const ownRole=await owner.$queryRaw<{allowed:boolean}[]>`SELECT NOT EXISTS (SELECT FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) acl
  WHERE p.oid='pharmacy_may_open_colleague_shift(text)'::regprocedure AND acl.grantee=0 AND acl.privilege_type='EXECUTE') AS allowed`;
 assert.equal(ownRole[0].allowed,true);
 const work=await post('/shifts',{staffId:employee.id,openingCash:0},201);
 assert.equal(work.staffId,employee.id);
 const reader=await owner.user.create({data:{tenantId:st.id,fullName:'Synthetic read-only',email:'reader-store@example.test',passwordHash:await hashPassword(password)}});
 await post('/shifts',{staffId:reader.id,openingCash:0},404);
 assert.equal(await get('/pos/shift/active'),null); // A supervisor assigning someone must not inherit the cashier's drawer.
 const ownerParallel=await post('/shifts',{staffId:actor.id,openingCash:0},201);
 assert.equal((await get('/pos/shift/active')).id,ownerParallel.id); // Two different active tills.
 const badSale={commandId:randomUUID(),shiftId:work.id,cartItems:[{productId:product.id,quantity:1}],paymentMethod:'CASH'};
 await post('/pos/checkout',badSale,409);
 assert.equal(await owner.checkoutCommand.count({where:{commandId:badSale.commandId}}),0);
 token=(await request(app).post(base+'/auth/login').send({email:employee.email,password}).expect(200)).body.data.accessToken;
 assert.equal((await get('/pos/shift/active')).id,work.id);await login();
 const closeOwner=await request(app).patch(base+'/shifts/'+ownerParallel.id+'/close').set('Authorization','Bearer '+token).send({closingCash:0});
 assert.equal(closeOwner.status,200);
 const closeStaff=await request(app).patch(base+'/shifts/'+work.id+'/close').set('Authorization','Bearer '+token).send({closingCash:0});
 assert.equal(closeStaff.status,200);
 await owner.storeMembership.updateMany({where:{tenantId:st.id,storeId:st.id,userId:actor.id},data:{revokedAt:new Date()}});
 await post('/shifts',{staffId:employee.id,openingCash:0},403);
 await owner.storeMembership.updateMany({where:{tenantId:st.id,storeId:st.id,userId:actor.id},data:{revokedAt:null}});
 await post('/shifts',{staffId:otherEmployee.id,openingCash:0},404);
 await owner.storeMembership.updateMany({where:{tenantId:st.id,storeId:st.id,userId:employee.id},data:{revokedAt:new Date()}});
 await post('/shifts',{staffId:employee.id,openingCash:0},404);
 await owner.storeMembership.updateMany({where:{tenantId:st.id,storeId:st.id,userId:employee.id},data:{revokedAt:null}});
 token=(await request(app).post(base+'/auth/login').send({email:employee.email,password}).expect(200)).body.data.accessToken;
 await post('/shifts',{staffId:actor.id,openingCash:0},403); // same grants, no office
 await get('/pos/refund-original?orderNumber='+otherOrderNum,403);
 await login();
 console.log('SHIFT_TARGET_PASS: same-store second operator; unscoped, unappointed, revoked and other-store denied; no PUBLIC execute.');
 const shift=await post('/shifts',{staffId:actor.id,openingCash:100},201);
 const countDrawer=async(id:string,amount:number,status=200)=>{
   const res=await request(app).patch(base+'/shifts/'+id+'/close').set('Authorization','Bearer '+token).send({closingCash:amount});
   assert.equal(res.status,status,JSON.stringify(res.body));return res.body;
 };
 const line=await command('/purchase-lines',{productId:product.id,stockLocationId:loc.id,orderedQuantity:10});
 const draft={purchaseLineId:line.id,lineRevision:1,batchNumber:'RC1-LOT',expiryDate:'2099-01-01T00:00:00.000Z',
 unitCost:'10.0000',delivered:8,released:7,quarantined:1,pending:0,rejected:0,sourceRevision:'RC1-A'};
 const first=await command('/receipt-approvals',draft);await command('/deliveries',{approvalId:first.id});
 const sale=await post('/pos/checkout',{commandId:randomUUID(),shiftId:shift.id,cartItems:[{productId:product.id,quantity:3}],paymentMethod:'CASH'},201);
 assert.equal(sale.totalAmount,'60');
 const record=await owner.order.findUniqueOrThrow({where:{id:sale.id},include:{items:true,payments:true}});
 assert.equal(record.financePolicyVersion,'RC1:'+pid);assert.equal(record.items[0].netAmount?.toFixed(),'60');
 assert.equal(record.payments[0].amount.toFixed(),'60');assert.equal(record.payments[0].method,'CASH');
 const allocation=await owner.saleBatchAllocation.findFirstOrThrow({where:{tenantId:st.id,orderId:sale.id}});
 const second=await command('/receipt-approvals',{...draft,lineRevision:2,sourceRevision:'RC1-B',unitCost:'12.0000',delivered:2,released:2,quarantined:0});
 await command('/deliveries',{approvalId:second.id});
 const dayPath=(when:number)=>'/daily-settlements/v2/store-days/'+taipeiBusinessDay(new Date(when)).date;
 await post('/daily-settlements',{shiftId:shift.id,date:new Date(yest).toISOString(),totalSales:999},409);
 const yesterday=await get(dayPath(yest));assert.equal(yesterday.netCash,'60');
 await post(dayPath(yest)+'/close',{fingerprint:yesterday.fingerprint},409);
 await countDrawer(shift.id,159,409);assert.equal((await owner.shift.findUniqueOrThrow({where:{id:shift.id}})).status,'OPEN');
 await countDrawer(shift.id,160);
 // A pre-upgrade closing count that does not actually reconcile must also fail the final gate.
 await owner.shift.update({where:{id:shift.id},data:{closingCash:159}});
 await post(dayPath(yest)+'/close',{fingerprint:yesterday.fingerprint},409);
 await owner.shift.update({where:{id:shift.id},data:{closingCash:160}});
 const empty=await post('/shifts',{staffId:actor.id,openingCash:7},201);await countDrawer(empty.id,7);
 const tryDelete=async(id:string)=>{const r=await request(app).delete(base+'/shifts/'+id).set('Authorization','Bearer '+token);
   assert.equal(r.status,409);assert.equal(r.body.error.code,'SHIFT_AUDIT_REQUIRED');};
 await tryDelete(empty.id);
 const scope={tenantId:st.id,storeId:st.id,actorId:actor.id};
 await verifyDrawerDayBoundaries(owner,scope,shift.id,yest,sale.id);
 const oldClose=await post(dayPath(yest)+'/close',{fingerprint:yesterday.fingerprint});
 assert(oldClose.closedId);await tryDelete(empty.id);
 await post('/shifts',{staffId:actor.id,openingCash:100},409);
 mock.timers.setTime(now);await login();
 const refundShift=await post('/shifts',{staffId:actor.id,openingCash:100},201);
 const lookup='/pos/refund-original?orderNumber=', selected=await get(lookup+sale.orderNumber);
 assert.equal(selected.id,sale.id);assert.equal(selected.items.length,1);
 assert.deepEqual(Object.keys(selected).sort(),['id','orderNumber','financePolicyVersion','status','totalAmount','discountAmount','paymentMethod','createdAt','items'].sort());
 assert.equal(selected.items[0].product.sku,product.sku);
 await get(lookup+otherOrderNum,404);await get(lookup+'POS-*',400);
 token=(await request(app).post(base+'/pos/staff-login').send({employeeCode:actor.employeeCode}).expect(200)).body.data.accessToken;
 await get(lookup+sale.orderNumber,403);await login();
 console.log('EXACT_REFUND_LOOKUP_PASS: previous-day printed number returns only the scoped sale; foreign, partial number and barcode rejected.');
 const options=await get('/pos/orders/'+sale.id+'/refund-options');assert.equal(options.policyVersion,'RC1:'+pid);
 const refund={payloadVersion:2,expectedRevision:0,policyVersion:options.policyVersion,commandId:randomUUID(),orderId:sale.id,
 orderItemId:options.lines[0].orderItemId,paymentId:options.payments[0].paymentId,amount:'20',quantity:'1',reason:'Synthetic refund'};
 // Wait on the actual store-day advisory lock while the production clock advances across Taipei midnight.
 // Positive clock values are synthetic; postgres really blocks the restricted HTTP posting transaction.
 const rolloverId=randomUUID();let closingRequest!:Promise<unknown>;
 await owner.$transaction(async tx=>{
   const today=taipeiBusinessDay(new Date(now));
   await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtextextended(${'day:'+st.id+':'+st.id+':'+today.date},0))`;
   mock.timers.setTime(today.end.getTime()-1000);await login();
   closingRequest=post('/pos/refund-commands',{...refund,commandId:rolloverId},409);
   // Do not lose an early error while waiting for proof of the actual lock wait.
   void closingRequest.catch(()=>{});
   let blocked=false;
   for(let i=0;i<50&&!blocked;i++){
     const [locks]=await tx.$queryRaw<{waiting:boolean}[]>`SELECT EXISTS(SELECT FROM pg_catalog.pg_locks held JOIN pg_catalog.pg_locks w
       ON (w.database,w.classid,w.objid,w.objsubid)=(held.database,held.classid,held.objid,held.objsubid)
       WHERE held.locktype='advisory' AND held.pid=pg_backend_pid() AND held.granted AND NOT w.granted) AS waiting`;
     blocked=locks.waiting;if(!blocked)await new Promise(resolve=>setTimeout(resolve,20));
   }
   assert.equal(blocked,true);mock.timers.setTime(today.end.getTime()+1000);
 });
 await closingRequest;
 assert.equal(await owner.refundFact.count({where:{commandId:rolloverId}}),0);assert.equal(await owner.checkoutCommand.count({where:{commandId:rolloverId}}),0);
 mock.timers.setTime(now);await login();
 console.log('MIDNIGHT_REFUND_LOCK_PASS: confirmed actual wait across Taipei midnight; no refund facts or command persisted.');
 const before=(await workspace()).balances;
 const receipt=await post('/pos/refund-commands',refund,201);assert.equal(receipt.result.remainingAmount,'40');
 assert.deepEqual(await post('/pos/refund-commands',refund,201),receipt);assert.deepEqual((await workspace()).balances,before);
 const ret=await command('/returns',{allocationId:allocation.id,stockLocationId:loc.id,observedBatchId:allocation.batchId,quantity:1,reason:'Observed unit'});
 await command('/return-releases',{returnId:ret.id,quantity:1,reason:'Test closed gate'},403);
 const end=await workspace(), qty=(kind:string)=>end.balances.filter((b:{disposition:string})=>b.disposition===kind).reduce((n:number,b:{quantity:number})=>n+b.quantity,0);
 assert.deepEqual([qty('RELEASED'),qty('QUARANTINE')],[6,2]);assert.equal((await owner.product.findUniqueOrThrow({where:{id:product.id}})).stockQuantity,8);
 const today=await get(dayPath(now));assert.equal(today.netCash,'-20');
 await post(dayPath(now)+'/close',{fingerprint:today.fingerprint},409);
 await countDrawer(refundShift.id,100,409);await countDrawer(refundShift.id,80);
 await verifyDrawerDayBoundaries(owner,scope,refundShift.id,now);
 console.log('DRAWER_DATE_BOUNDARIES_PASS: paid and refund drawers in UTC, Asia/Taipei and America/Los_Angeles; start inclusive, end exclusive, unlinked paid order rejected.');
 await post(dayPath(now)+'/close',{fingerprint:today.fingerprint});assert.deepEqual(await get(dayPath(yest)),oldClose);
 const amend={id:randomUUID(),expectedRevision:0,closeId:oldClose.closedId,fingerprint:oldClose.fingerprint,correctedCashNet:'59',reason:'Synthetic counted till correction',evidenceRef:'SYN-COUNT-1'};
 const amendment=await post(dayPath(yest)+'/corrections',amend);
 assert.deepEqual(await post(dayPath(yest)+'/corrections',amend),amendment);
 const log=await get(dayPath(yest)+'/corrections');assert.deepEqual([log.originalCashNet,log.amendedCashNet,log.entries.length],['60','59',1]);
 assert.deepEqual(await get(dayPath(yest)),oldClose);
 const disposition={commandId:randomUUID(),returnId:ret.id,quantity:1,reason:'Synthetic physical disposal',outcome:'SCRAPPED',evidenceRef:'SYN-DISPOSAL-01'};
 const removed=await post(stock+'/return-dispositions',disposition);
 assert.equal(removed.id,removed.movementId);assert.equal(removed.commandId,disposition.commandId);assert.equal(removed.remaining,0);assert.deepEqual(await post(stock+'/return-dispositions',disposition),removed);
 await post(stock+'/return-dispositions',{...disposition,commandId:randomUUID()},409);
 const reconciled=await get(stock+'/ledger-replay/'+product.id);assert.equal(reconciled.matches,true);
 const final=await workspace();assert.equal(final.returns[0].disposedQuantity,1);
 assert.equal((await owner.product.findUniqueOrThrow({where:{id:product.id}})).stockQuantity,7);
 // New business dates: these negatives do not change the reference +60/-20 closes or 8/6/2 acceptance.
 const next=now+86400000;
 const startShift=async(on:number)=>{
   await owner.shift.updateMany({where:{tenantId:st.id,staffId:actor.id,status:'OPEN'},data:{status:'CLOSED',closedAt:new Date(on-1)}});
   mock.timers.setTime(on);await login();
   return owner.shift.create({data:{tenantId:st.id,staffId:actor.id,openedAt:new Date(on)}});
 };
 const extraShift=await startShift(next);
 const checkout=(cartItems:object[],extras={})=>post('/pos/checkout',{commandId:randomUUID(),shiftId:extraShift.id,
   cartItems,paymentMethod:'CASH',...extras},201);
 const unit={productId:product.id,quantity:1};
 // A standard single-tender cashier can correct an overprecise quote. The authoritative
 // 422 is emitted by the checkout POST and its full transaction (including provisional debit) aborts.
 await owner.product.update({where:{id:product.id},data:{retailPrice:'0.99'}});
 const beforeBadQuote=await workspace(), badQuoteId=randomUUID();
 const badQuote=await request(app).post(base+'/pos/checkout').set('Authorization','Bearer '+token)
   .send({commandId:badQuoteId,shiftId:extraShift.id,paymentMethod:'CASH',cartItems:[{...unit,discountRate:5.5}]});
 assert.equal(badQuote.status,422);assert.equal(badQuote.body.success,false);
 assert.equal(badQuote.body.error.code,'INVALID_EXACT_AMOUNT');
 assert.deepEqual(badQuote.body.error.command,{code:'VALIDATION',requestId:badQuote.body.error.command.requestId,retryability:'NONE',outcomeStatus:'REJECTED'});
 assert.equal(await owner.checkoutCommand.count({where:{commandId:badQuoteId}}),0);
 assert.deepEqual((await workspace()).balances,beforeBadQuote.balances);
 console.log('EXACT_AMOUNT_REJECTION_PASS: ordinary checkout rejects 0.99 less 5.5% with definite 422 before committing stock or command.');
 await owner.product.update({where:{id:product.id},data:{retailPrice:'199'}});
 const mixed=await checkout([{...unit,discountRate:5}],{payments:[{method:'CASH',amount:100},{method:'CARD',amount:89.05}]});
 await owner.product.update({where:{id:product.id},data:{retailPrice:'20'}});
 const mixBefore=await owner.order.findUniqueOrThrow({where:{id:mixed.id},include:{payments:{orderBy:{id:'asc'}}}});
 assert.equal(mixBefore.totalAmount.toFixed(),'189.05');
 assert.deepEqual(Object.fromEntries(mixBefore.payments.map(p=>[p.method,p.amount.toFixed()])),{CASH:'100',CARD:'89.05'});
 await get('/pos/orders/'+mixed.id+'/refund-options',409);
 await post('/pos/refund-commands',{...refund,commandId:randomUUID(),orderId:mixed.id},409);
 assert.deepEqual(await owner.order.findUnique({where:{id:mixed.id},include:{payments:{orderBy:{id:'asc'}}}}),mixBefore);
 assert.equal(await owner.refundFact.count({where:{orderId:mixed.id}}),0);
 const m=await checkout([unit,unit]), mr=await get('/pos/orders/'+m.id+'/refund-options');
 assert.equal(mr.lines.length,2);assert.equal(mr.remainingAmount,'40');
 const whole={...refund,wholeOrder:true,commandId:randomUUID(),orderId:m.id,orderItemId:mr.lines[0].orderItemId,
    paymentId:mr.payments[0].paymentId,amount:'40',quantity:'1'};
 await post('/pos/refund-commands',{...whole,commandId:randomUUID(),amount:'20'},409);
 assert.equal(await owner.refundFact.count({where:{orderId:m.id}}),0);
 const mb=(await workspace()).balances,full=await post('/pos/refund-commands',whole,201);
 assert.deepEqual(await post('/pos/refund-commands',whole,201),full);assert.equal(full.result.revision,2);assert.equal(full.result.remainingAmount,'0');
 const report=await get('/shifts/'+extraShift.id+'/report');assert.equal(report.refundCount,1);assert.equal(report.refundTotal,40);
 assert.equal(full.result.lines.length,2);assert.equal(await owner.refundFact.count({where:{commandId:whole.commandId}}),2);
 assert.deepEqual((await workspace()).balances,mb);assert.equal((await get('/pos/orders/'+m.id+'/refund-options')).remainingAmount,'0');
 const delayed=await checkout([unit],{paymentMethod:'CARD'}),dr=await get('/pos/orders/'+delayed.id+'/refund-options');
 const late={...refund,commandId:randomUUID(),orderId:delayed.id,orderItemId:dr.lines[0].orderItemId,
   paymentId:dr.payments[0].paymentId,reason:'Synthetic owner exception for late card return'};
 const lateDay=next+8*86400000; mock.timers.setTime(lateDay);await login();
 await post('/pos/refund-commands',late,409); // prior-day open shift is not valid
 await startShift(lateDay);
 await owner.$executeRaw`UPDATE store_policy_officers SET office='SUPERVISOR' WHERE tenant_id=${st.id} AND store_id=${st.id} AND actor_id=${actor.id}`;
 await post('/pos/refund-commands',late,403);assert.equal(await owner.refundFact.count({where:{orderId:delayed.id}}),0);
 await owner.$executeRaw`UPDATE store_policy_officers SET office='OWNER' WHERE tenant_id=${st.id} AND store_id=${st.id} AND actor_id=${actor.id}`;
 const lateReceipt=await post('/pos/refund-commands',late,201);assert.equal(lateReceipt.result.method,'CARD');
 const a=await owner.auditLog.findFirstOrThrow({where:{commandId:late.commandId,action:'LATE_REFUND_APPROVED'}});
 assert.equal(a.reason,late.reason);assert.equal(a.userId,actor.id);
 assert.equal((await get(dayPath(lateDay))).netCash,'0');
 // A late opening POST really waits on PostgreSQL's employee-row lock. The
 // clock crosses Taipei midnight after the existing day check and before insert.
 const beforeShift=await owner.shift.count({where:{tenantId:st.id,staffId:employee.id}});
 const openingDay=taipeiBusinessDay(new Date(lateDay+2*86400000));
 mock.timers.setTime(openingDay.end.getTime()-1000);await login();
 let delayedOpen!:Promise<request.Response>;
 await owner.$transaction(async tx=>{
   const [holding]=await tx.$queryRaw<{pid:number}[]>`SELECT pg_backend_pid() AS pid FROM users WHERE id=${employee.id} FOR UPDATE`;
   delayedOpen=request(app).post(base+'/shifts').set('Authorization','Bearer '+token)
     .send({staffId:employee.id,openingCash:0}).then(res=>res);
   void delayedOpen.catch(()=>{});
   let blocked=false;
   for(let i=0;i<50&&!blocked;i++){
     const [locks]=await owner.$queryRaw<{waiting:boolean}[]>`SELECT EXISTS(SELECT FROM pg_stat_activity
       WHERE usename='policy_runtime' AND wait_event_type='Lock' AND ${holding.pid}::integer=ANY(pg_blocking_pids(pid))
         AND query LIKE '%SELECT id FROM users WHERE tenant_id =%FOR UPDATE%') AS waiting`;
     blocked=locks.waiting;if(!blocked)await new Promise(resolve=>setTimeout(resolve,20));
   }
   assert.equal(blocked,true);mock.timers.setTime(openingDay.end.getTime()+1000);
 });
 const lateOpen=await delayedOpen;
 assert.equal(lateOpen.status,409,JSON.stringify(lateOpen.body));assert.equal(lateOpen.body.error.code,'SHIFT_CROSSED_MIDNIGHT');
 assert.equal(await owner.shift.count({where:{tenantId:st.id,staffId:employee.id}}),beforeShift);
 console.log('MIDNIGHT_SHIFT_LOCK_PASS: actual employee-lock wait crossed midnight; zero new drawer rows.');
 const decimalShift=await post('/shifts',{staffId:employee.id,openingCash:0},201);
 await owner.product.update({where:{id:product.id},data:{retailPrice:'199'}});
 token=(await request(app).post(base+'/auth/login').send({email:employee.email,password}).expect(200)).body.data.accessToken;
 const decimalSale=await post('/pos/checkout',{commandId:randomUUID(),shiftId:decimalShift.id,cartItems:[{...unit,discountRate:5}],paymentMethod:'CASH'},201);
 assert.equal(decimalSale.totalAmount,'189.05');await login();
 await countDrawer(decimalShift.id,189,409);await countDrawer(decimalShift.id,189.05);
 const counted=await owner.shift.findUniqueOrThrow({where:{id:decimalShift.id}});
 assert.equal(counted.status,'CLOSED');assert.equal(counted.closingCash?.toFixed(),'189.05');
 console.log('FRACTIONAL_DRAWER_PASS: formal cash sale 189.05, integer close refused, exact 189.05 count committed.');
 const updated=await get(policy);
 await post(policy,{id:randomUUID(),expectedRevision:updated.events[0].revision,kind:'REVOKE',proposalId:pid,reason:'Synthetic end of trial'});
 await tryDelete(empty.id);assert.equal((await owner.shift.findUniqueOrThrow({where:{id:empty.id}})).closingCash?.toFixed(),'7');
 console.log('DRAWER_AUDIT_PASS: a counted empty shift cannot be removed before close, after close or after revocation.');
 console.log('DRAWER_GATE_PASS: opening float 100; +60 yields counted 160, refund-only -20 yields counted 80. Open/missing or mismatched drawer and reopening a closed day rejected through real HTTP.');
 console.log('REFUND_BOUNDARIES_PASS: legal mixed sale immutable / refunds denied; atomic 2-line full credited 40 once; wrong total adds no facts; stale shift denied; overdue supervisor denied / owner reason audited; card refund does not debit cash.');
 console.log('DOCUMENTED_DISPOSITION_PASS: original 8/6/2 preserved at acceptance; separate scrapping operation consumed own returned unit once; replay and duplicate removal rejected; physical 7, ledger reconciled');
 console.log('IMMUTABLE_CLOSE_CORRECTION_PASS: 60 original/59 amended separately with reason, replay, same original settlement');
 console.log('FORMAL_HTTP_PASS: owner password required; snapshots TWD 60; refund 20 once; no stock from refund; release denied; physical/sellable/quarantine 8/6/2; immutable day +60, refund day -20, net +40');
 }finally{mock.timers.reset();await owner.$disconnect();await basePrisma.$disconnect();}
}
fixture().catch(e=>{console.error(e);process.exitCode=1});
